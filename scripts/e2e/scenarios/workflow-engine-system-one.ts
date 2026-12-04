import { sql } from "../db";
// SystemOne in the workflow engine: the save warning and the run-start gate when a
// provider is not configured, the `system-one-decide` tool, a decision with a human
// review band (approved with an override, rejected, out of band), and the
// system-one-extraction node.
//
// Extraction uses the existing Cloudflare provider against a local Workers AI mock.
// The test-only origin override preserves the account path and Cloudflare response envelope.
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  callToolErr,
  callToolOk,
  createWorkflow,
  getRunDetail,
  outputOf,
  pointLayaAtMock,
  registerWorker,
  respondApproval,
  setGlobalConfig,
  stepOf,
  systemOneDecisionAnswer,
  triggerWorkflow,
  type WorkflowDef,
  waitForApproval,
  waitForRun,
} from "./workflow-helpers";

const TEAM_QUESTION = {
  type: "choice",
  instructions: "Which team handles it?",
  criteria: { billing: "Charges", technical: "Bugs and outages" },
};

function decisionNode(extra: Record<string, unknown> = {}, next?: Record<string, string>) {
  return {
    id: "decide",
    type: "system-one-decision",
    inputs: { lead: "trigger.lead" },
    config: {
      provider: "laya",
      state: "{{lead}}",
      questions: { team: TEAM_QUESTION },
      returns: { team: { type: "choice" } },
      maxRetries: 0,
      ...extra,
    },
    next,
  };
}

function extractionNode(state: string, config: Record<string, unknown> = {}) {
  return {
    id: "extract",
    type: "system-one-extraction",
    config: {
      state,
      fields: { order_id: { type: "text", instructions: "Order number" } },
      maxRetries: 0,
      timeoutMs: 2000,
      ...config,
    },
  };
}

export const workflowEngineSystemOne: Scenario = {
  name: "workflow-engine-system-one",
  order: 325,
  async run(ctx) {
    const marker = `s1-${ctx.nonce}`;
    const workerId = await registerWorker(ctx, "wf-s1");
    const connection = await ctx.connectMcp(workerId);
    const cleanups: Array<() => Promise<void>> = [];
    const workflows: string[] = [];
    const track = async (name: string, definition: WorkflowDef) => {
      const id = await createWorkflow(ctx, name, definition, {}, workerId);
      workflows.push(id);
      return id;
    };

    try {
      // ── not configured: warn at save, refuse at run start ───────────────────
      const decisionOnly: WorkflowDef = { nodes: [decisionNode()] };
      const unconfigured = await ctx.api("POST", "/api/workflows", {
        agentId: workerId,
        body: { name: `wf-s1-unconfigured-${ctx.nonce}`, definition: decisionOnly },
      });
      expectStatus(unconfigured, [201], "save a decision workflow without a laya setup");
      const unconfiguredBody = asRecord(unconfigured.json);
      workflows.push(asString(unconfiguredBody.id, "workflow id"));
      const warnings = unconfiguredBody.warnings;
      expect(
        Array.isArray(warnings) && warnings.some((warning) => String(warning).includes("LAYA")),
        `save warns that laya is not configured: ${JSON.stringify(warnings)}`,
      );

      const viaTool = await callToolOk(connection, "create-workflow", {
        name: `wf-s1-tool-${ctx.nonce}`,
        definition: decisionOnly,
      });
      workflows.push(asString(asRecord(viaTool.structured.workflow).id, "tool workflow id"));
      expect(
        Array.isArray(viaTool.structured.warnings) &&
          viaTool.structured.warnings.some((warning) => String(warning).includes("LAYA")),
        "create-workflow reports the same warning in data.warnings",
      );

      const blocked = await triggerWorkflow(
        ctx,
        workflows[0] as string,
        { lead: { message: "hi" } },
        { agentId: workerId },
      );
      const blockedRun = await waitForRun(ctx, blocked.runId, "failed", 15_000, "gated run");
      expect(blockedRun.steps.length === 0, "a gated run executes no node");
      expect(
        String(blockedRun.run.error).includes("LAYA"),
        `the gated run names the missing setting: ${String(blockedRun.run.error)}`,
      );

      const unconfiguredTool = await callToolErr(
        connection,
        "system-one-decide",
        { provider: "laya", state: "x", questions: { q: { type: "noul", instructions: "ok?" } } },
        "LAYA",
      );
      expect(unconfiguredTool.structured.providerUnavailable !== true, "laya is only unconfigured");
      // OpenRouter refuses a gateway base URL (the SUT points OPENROUTER_BASE_URL at the mock).
      const refused = await callToolErr(connection, "system-one-decide", {
        provider: "openrouter",
        state: "x",
        questions: { q: { type: "noul", instructions: "ok?" } },
      });
      expect(
        refused.structured.providerUnavailable === true,
        "a deployment-refused provider reports providerUnavailable",
      );
      await callToolErr(
        connection,
        "system-one-decide",
        {
          provider: "typesafe",
          state: "x",
          questions: { q: { type: "noul", instructions: "ok?" } },
        },
        "TYPESAFE_API_KEY",
      );

      // ── extraction: warn, gate, authoring rules ─────────────────────────────
      const extractionOnly: WorkflowDef = { nodes: [extractionNode("an order mail")] };
      const extractionSaved = await ctx.api("POST", "/api/workflows", {
        agentId: workerId,
        body: { name: `wf-s1-extract-${ctx.nonce}`, definition: extractionOnly },
      });
      expectStatus(extractionSaved, [201], "save an extraction workflow without Cloudflare");
      const extractionId = asString(asRecord(extractionSaved.json).id, "extraction workflow id");
      workflows.push(extractionId);
      const extractionWarnings = asRecord(extractionSaved.json).warnings;
      expect(
        Array.isArray(extractionWarnings) &&
          extractionWarnings.some((warning) => String(warning).includes("CLOUDFLARE")),
        `save warns that Cloudflare is not configured: ${JSON.stringify(extractionWarnings)}`,
      );
      const unsupportedExtraction = await ctx.api("POST", "/api/workflows", {
        agentId: workerId,
        body: {
          name: `wf-s1-unsupported-extraction-${ctx.nonce}`,
          definition: { nodes: [extractionNode("an order mail", { provider: "laya" })] },
        },
      });
      expectStatus(unsupportedExtraction, [400], "Laya extraction remains unsupported");
      const gated = await triggerWorkflow(ctx, extractionId, {}, { agentId: workerId });
      const gatedRun = await waitForRun(ctx, gated.runId, "failed", 15_000, "gated extraction run");
      expect(
        gatedRun.steps.length === 0 && String(gatedRun.run.error).includes("CLOUDFLARE"),
        `extraction run is gated before any node: ${String(gatedRun.run.error)}`,
      );

      const withRetry = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `wf-s1-retry-${ctx.nonce}`,
          definition: { nodes: [{ ...extractionNode("x"), retry: { maxRetries: 1 } }] },
        },
      });
      expectStatus(withRetry, [400], "a system-one node with an engine retry policy");
      expect(String(asRecord(withRetry.json).error).includes("retry"), "retry rule is explained");
      const badField = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `wf-s1-field-${ctx.nonce}`,
          definition: {
            nodes: [
              {
                ...extractionNode("x"),
                config: { state: "x", fields: { "bad.id": { type: "text" } } },
              },
            ],
          },
        },
      });
      expectStatus(badField, [400], "an extraction field id with a dot");
      const stringNext = await ctx.api("POST", "/api/workflows", {
        body: {
          name: `wf-s1-next-${ctx.nonce}`,
          definition: {
            nodes: [
              {
                ...decisionNode({
                  humanReview: { band: { min: 0.5, max: 0.8 }, approvers: { policy: "any" } },
                }),
                next: "after",
              },
              { id: "after", type: "script", config: { runtime: "bash", script: "echo x" } },
            ],
          },
        },
      });
      expectStatus(stringNext, [400], "humanReview needs a port map next");

      // ── configured: the decide tool ─────────────────────────────────────────
      cleanups.push(
        await setGlobalConfig(ctx, "OPENAI_DECISIONS_API_KEY", "e2e-decisions-key", true),
      );
      cleanups.push(
        await setGlobalConfig(ctx, "OPENAI_DECISIONS_BASE_URL", `${ctx.llm.origin}/gateway/v1/`),
      );
      const gatewayId = await track(`wf-gateway-${ctx.nonce}`, {
        nodes: [decisionNode({ provider: "openai" })],
      });
      const gatewayRun = await triggerWorkflow(
        ctx,
        gatewayId,
        { lead: marker },
        { agentId: workerId },
      );
      const detail = await waitForRun(
        ctx,
        gatewayRun.runId,
        "completed",
        30_000,
        "gateway decision",
      );
      expect(
        asRecord(asRecord(outputOf(detail, "decide").answers).team).choice === "technical",
        "workflow returns the gateway decision",
      );
      cleanups.push(await pointLayaAtMock(ctx));
      ctx.llm.setSystemOneResponder((body) =>
        systemOneDecisionAnswer(body, { choice: { team: "technical" }, confidence: { team: 0.9 } }),
      );
      const decided = await callToolOk(connection, "system-one-decide", {
        provider: "laya",
        state: { message: `tool call ${marker}` },
        questions: {
          team: TEAM_QUESTION,
          fit: { type: "noul", instructions: "A real lead?" },
        },
        maxRetries: 0,
      });
      const toolAnswers = asRecord(decided.structured.answers);
      expect(
        asRecord(toolAnswers.team).choice === "technical" &&
          asRecord(toolAnswers.fit).type === "noul",
        `decide tool answers: ${JSON.stringify(toolAnswers)}`,
      );
      expect(
        decided.structured.model === "laya-rl-agent" &&
          typeof decided.structured.requestId === "string" &&
          asRecord(decided.structured.usage).input_tokens === 12,
        "decide tool reports model, request id and usage",
      );
      const seen = ctx.llm.requestsTo("/systemone").at(-1);
      expect(
        seen?.headers.authorization === "Bearer e2e-laya-key" &&
          JSON.stringify(asRecord(seen.body).state).includes(marker) &&
          !("model" in asRecord(seen.body)),
        "decide tool sent the key and state, and no model (laya has no default)",
      );
      await callToolErr(
        connection,
        "system-one-decide",
        { provider: "laya", state: "x", questions: { q: { type: "bogus", instructions: "x" } } },
        "Invalid decision request",
      );
      ctx.llm.setSystemOneResponder(() => ({
        model: "laya-rl-agent",
        answers: {},
        usage: { input_tokens: 1, output_tokens: 0 },
      }));
      await callToolErr(
        connection,
        "system-one-decide",
        {
          provider: "laya",
          state: "x",
          questions: { team: TEAM_QUESTION },
          maxRetries: 0,
        },
        "team",
      );

      // ── human review band ───────────────────────────────────────────────────
      const reviewFlow: WorkflowDef = {
        nodes: [
          decisionNode(
            {
              humanReview: {
                band: { min: 0.5, max: 0.8 },
                approvers: { policy: "any" },
                title: `Check the lead ${marker}`,
              },
            },
            { approved: "ok", rejected: "no", timeout: "no" },
          ),
          {
            id: "ok",
            type: "script",
            inputs: { d: "decide" },
            config: {
              runtime: "bash",
              script: "echo team-$0",
              args: ["{{d.answers.team.choice}}"],
            },
          },
          { id: "no", type: "script", config: { runtime: "bash", script: "echo discarded" } },
        ],
      };
      const reviewId = await track("wf-s1-review", reviewFlow);
      const lead = { lead: { message: `please help ${marker}` } };

      // In band (0.7): the node parks, a person overrides the team.
      ctx.llm.setSystemOneResponder((body) =>
        systemOneDecisionAnswer(body, { choice: { team: "technical" }, confidence: { team: 0.7 } }),
      );
      const approvedRun = await triggerWorkflow(ctx, reviewId, lead, { agentId: workerId });
      const card = await waitForApproval(ctx, approvedRun.runId);
      expect(card.title === `Check the lead ${marker}`, "review card keeps the node title");
      const cardQuestions = asRecords(card, "questions");
      expect(
        cardQuestions[0]?.id === "$confirm" &&
          cardQuestions[0]?.type === "approval" &&
          cardQuestions[1]?.id === "team" &&
          cardQuestions[1]?.type === "single-select",
        `review card questions: ${JSON.stringify(cardQuestions.map((q) => [q.id, q.type]))}`,
      );
      expect(
        asRecords(cardQuestions[1] ?? {}, "options")
          .map((o) => o.value)
          .join(",") === "billing,technical",
        "the select offers the node's options",
      );
      expect(
        (await getRunDetail(ctx, approvedRun.runId)).run.status === "waiting",
        "the run waits for the reviewer",
      );
      await respondApproval(ctx, String(card.id), {
        $confirm: { approved: true },
        team: "billing",
      });
      const approvedDetail = await waitForRun(
        ctx,
        approvedRun.runId,
        "completed",
        30_000,
        "approved review",
      );
      const reviewed = outputOf(approvedDetail, "decide");
      expect(stepOf(approvedDetail, "decide").nextPort === "approved", "decision left by approved");
      expect(
        asRecord(asRecord(reviewed.answers).team).choice === "billing",
        "the person's choice replaced the model's",
      );
      const review = asRecord(reviewed.review);
      expect(
        review.status === "approved" && review.approvalRequestId === card.id,
        `review block: ${JSON.stringify(review)}`,
      );
      const teamReview = asRecord(asRecord(review.questions).team);
      expect(
        teamReview.inBand === true &&
          teamReview.decidedBy === "human" &&
          teamReview.modelAnswer === "technical" &&
          teamReview.confidence === 0.7,
        `the override stays auditable: ${JSON.stringify(teamReview)}`,
      );
      expect(
        outputOf(approvedDetail, "ok").stdout === "team-billing",
        "downstream saw the override",
      );

      // Rejected: the model's answer stays, the node leaves by `rejected`.
      const rejectedRun = await triggerWorkflow(ctx, reviewId, lead, { agentId: workerId });
      const rejectedCard = await waitForApproval(ctx, rejectedRun.runId);
      await respondApproval(ctx, String(rejectedCard.id), { $confirm: { approved: false } });
      const rejectedDetail = await waitForRun(
        ctx,
        rejectedRun.runId,
        "completed",
        30_000,
        "rejected review",
      );
      expect(stepOf(rejectedDetail, "decide").nextPort === "rejected", "decision left by rejected");
      const rejectedOut = outputOf(rejectedDetail, "decide");
      expect(
        asRecord(asRecord(rejectedOut.answers).team).choice === "technical" &&
          asRecord(rejectedOut.review).status === "rejected",
        "a rejection keeps the model's answer",
      );
      expect(outputOf(rejectedDetail, "no").stdout === "discarded", "rejected branch ran");

      // Out of band (0.95): no card, the answer passes straight through.
      ctx.llm.setSystemOneResponder((body) =>
        systemOneDecisionAnswer(body, {
          choice: { team: "technical" },
          confidence: { team: 0.95 },
        }),
      );
      const passRun = await triggerWorkflow(ctx, reviewId, lead, { agentId: workerId });
      const passDetail = await waitForRun(ctx, passRun.runId, "completed", 30_000, "out of band");
      const passOut = outputOf(passDetail, "decide");
      expect(asRecord(passOut.review).status === "not_required", "no review needed out of band");
      expect(outputOf(passDetail, "ok").stdout === "team-technical", "answer passed through");
      const cards = await ctx.api("GET", `/api/approval-requests?workflowRunId=${passRun.runId}`);
      expect(asRecords(cards.json, "approvalRequests").length === 0, "no approval card was raised");

      // Extraction uses Cloudflare's account path, bearer, and response envelope.
      const reservedWrite = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "CLOUDFLARE_API_BASE_URL", value: ctx.llm.origin },
      });
      expectStatus(reservedWrite, [400], "the Cloudflare override is deployment-only");
      cleanups.push(
        await setGlobalConfig(ctx, "CLOUDFLARE_ACCOUNT_ID", "0123456789abcdef0123456789abcdef"),
      );
      cleanups.push(
        await setGlobalConfig(ctx, "CLOUDFLARE_API_TOKEN", "e2e-cloudflare-token", true),
      );
      const invalidExtractDefault = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER", value: "openai" },
      });
      expectStatus(
        invalidExtractDefault,
        [400],
        "reject a decision host as the extraction default",
      );
      expect(
        String(asRecord(invalidExtractDefault.json).error).includes(
          "Invalid SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER value",
        ),
        "the validator names the extraction default",
      );
      cleanups.push(
        await setGlobalConfig(ctx, "SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER", "cloudflare"),
      );
      // Keep these workflows so coverage can read their completed steps.
      ctx.llm.setSystemOneResponder(undefined);
      for (const explicitProvider of [true, false]) {
        const cloudflareExtractFlow = await createWorkflow(
          ctx,
          explicitProvider ? "wf-s1-extract-cloudflare-run" : "wf-s1-extract-default-run",
          {
            nodes: [
              extractionNode(`Order ${marker} shipped to Barcelona`, {
                ...(explicitProvider ? { provider: "cloudflare" } : {}),
                fields: {
                  order_id: { type: "text", instructions: "Order number" },
                  parcels: { type: "number", instructions: "Parcels shipped" },
                },
              }),
            ],
          },
          {},
          workerId,
        );
        const clairicBefore = ctx.llm.requestsTo("/clairic").length;
        const decideCallsBeforeExtract = ctx.llm.requestsTo("/systemone").length;
        const extractionRun = await triggerWorkflow(
          ctx,
          cloudflareExtractFlow,
          {},
          { agentId: workerId },
        );
        const extractionDetail = await waitForRun(
          ctx,
          extractionRun.runId,
          "completed",
          20_000,
          "Cloudflare extraction run",
        );
        const extracted = outputOf(extractionDetail, "extract");
        const extractedAnswers = asRecord(extracted.answers);
        expect(
          asRecord(extractedAnswers.order_id).type === "text" &&
            asRecord(extractedAnswers.order_id).value === "e2e" &&
            asRecord(extractedAnswers.parcels).type === "number" &&
            asRecord(extractedAnswers.parcels).value === 1 &&
            asRecord(extractedAnswers.parcels).confidence === 0.9,
          `the step output carries one typed answer per field: ${JSON.stringify(extractedAnswers)}`,
        );
        expect(
          extracted.model === "clairic" && asRecord(extracted.usage).input_tokens === 10,
          "the step output reports the model and usage the host returned",
        );
        const clairicCalls = ctx.llm.requestsTo("/clairic");
        const clairicSeen = clairicCalls.at(-1);
        const clairicBody = asRecord(clairicSeen?.body);
        expect(
          clairicCalls.length === clairicBefore + 1 &&
            clairicSeen?.path ===
              "/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/@cf/cloudflare/clairic" &&
            clairicSeen?.headers.authorization === "Bearer e2e-cloudflare-token" &&
            String(clairicBody.state).includes(marker) &&
            Object.keys(asRecord(clairicBody.fields)).join(",") === "order_id,parcels" &&
            clairicBody.model === "clairic",
          `Extraction must send the token, state, fields, and Clairic model: ${JSON.stringify(clairicSeen?.body)}`,
        );
        expect(
          ctx.llm.requestsTo("/systemone").length === decideCallsBeforeExtract,
          "extraction did not use the decision route",
        );
      }

      // ── extraction: clairic-27b reports an answer it could not locate as a null span ──
      // Verbatim shapes of clairic-27b answers: a null value, a value with no unique literal
      // match, and list items it could not locate (`spans` entries of null).
      const nullAnswer = {
        type: "text",
        value: null,
        valid: true,
        raw: "null",
        span: null,
        p_null: 0.97,
      };
      const textField = { type: "text", instructions: "Order number" };
      const listField = { type: "list", items: "text", instructions: "Areas touched" };
      const listAnswer = (spans: unknown) => ({
        type: "list",
        value: ["CLAUDE.md", "apps/ui/CLAUDE.md"],
        confidences: [0.88, 0.51],
        valid: true,
        p_null: 0.05,
        spans,
      });
      const spanCases: Array<{
        label: string;
        field: Record<string, unknown>;
        answer: Record<string, unknown>;
        // The answer as the node outputs it, or the validation error the step fails on.
        out?: Record<string, unknown>;
        error?: string;
      }> = [
        {
          label: "null value, null span",
          field: textField,
          answer: nullAnswer,
          out: { value: null },
        },
        {
          label: "null value, no span",
          field: textField,
          answer: { type: "text", value: null, p_null: 0.99 },
          out: { value: null },
        },
        {
          label: "value with a null span",
          field: textField,
          answer: { ...nullAnswer, value: "docs", raw: '"docs"' },
          out: { value: "docs" },
        },
        {
          label: "value with a reversed span",
          field: textField,
          answer: { type: "text", value: "A-1", span: [9, 3] },
          error: 'answer "order_id".span must be [start, end] offsets',
        },
        {
          label: "list with null spans",
          field: listField,
          answer: listAnswer([null, null]),
          out: { value: ["CLAUDE.md", "apps/ui/CLAUDE.md"], spans: [null, null] },
        },
        {
          label: "list with a null and a located span",
          field: listField,
          answer: listAnswer([[24, 33], null]),
          out: { spans: [[24, 33], null] },
        },
        {
          label: "list with a reversed span",
          field: listField,
          answer: listAnswer([null, [33, 24]]),
          error: 'answer "order_id".spans must be a list of [start, end] offsets',
        },
      ];
      for (const { label, field, answer: orderId, out, error: wantError } of spanCases) {
        ctx.llm.setSystemOneResponder(() => ({
          model: "clairic-27b",
          answers: { order_id: orderId },
          usage: { input_tokens: 10, output_tokens: 0 },
        }));
        const spanFlow = await createWorkflow(
          ctx,
          `wf-s1-extract-span-${label.replaceAll(" ", "-").replaceAll(",", "")}`,
          {
            nodes: [
              extractionNode(`Order ${marker}`, {
                provider: "cloudflare",
                fields: { order_id: field },
              }),
            ],
          },
          {},
          workerId,
        );
        const spanRun = await triggerWorkflow(ctx, spanFlow, {}, { agentId: workerId });
        const spanDetail = await waitForRun(
          ctx,
          spanRun.runId,
          out ? "completed" : "failed",
          20_000,
          `extraction run (${label})`,
        );
        if (out) {
          const answer = asRecord(asRecord(outputOf(spanDetail, "extract").answers).order_id);
          const matches = Object.entries(out).every(
            ([key, want]) => JSON.stringify(answer[key]) === JSON.stringify(want),
          );
          expect(
            matches && !("raw" in answer) && (field === listField || !("span" in answer)),
            `${label}: the answer keeps its value and drops the null span: ${JSON.stringify(answer)}`,
          );
        } else {
          const error = String(stepOf(spanDetail, "extract").error);
          expect(
            error.includes(String(wantError)),
            `${label}: the step fails on the span: ${error}`,
          );
        }
      }
      ctx.llm.setSystemOneResponder(undefined);

      // ── extraction: configured, strict token check, no outbound call ────────
      // Not tracked for cleanup: deleting a workflow deletes its runs, and the coverage
      // report reads node types from the step rows that survive the run.
      const extractFlow = await createWorkflow(
        ctx,
        "wf-s1-extract-run",
        { nodes: [extractionNode("{{ghost.value}}")] },
        {},
        workerId,
      );
      const decisionCallsBefore = ctx.llm.requestsTo("/systemone").length;
      const extractRun = await triggerWorkflow(ctx, extractFlow, {}, { agentId: workerId });
      const extractDetail = await waitForRun(
        ctx,
        extractRun.runId,
        "failed",
        20_000,
        "extraction run",
      );
      const extractStep = stepOf(extractDetail, "extract");
      expect(
        extractStep.status === "failed" && String(extractStep.error).includes("ghost.value"),
        `extraction step fails on its unresolved token: ${String(extractStep.error)}`,
      );
      const stepRow = ctx.db.get<{ nodeType: string }>(
        sql`SELECT "nodeType" FROM workflow_run_steps WHERE "runId" = ${extractRun.runId} AND "nodeId" = 'extract'`,
      );
      expect(stepRow?.nodeType === "system-one-extraction", "the step row has the extraction type");
      expect(
        ctx.llm.requestsTo("/systemone").length === decisionCallsBefore,
        "the failed token check sent nothing to a SystemOne host",
      );
    } finally {
      ctx.llm.setSystemOneResponder(undefined);
      for (const cleanup of cleanups.reverse()) await cleanup();
      for (const id of workflows) await ctx.api("DELETE", `/api/workflows/${id}`);
      await connection.close();
    }
  },
};
