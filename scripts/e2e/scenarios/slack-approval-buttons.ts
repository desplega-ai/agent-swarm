import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  createWorkflow,
  registerWorker,
  respondApproval,
  stepOf,
  triggerWorkflow,
  waitForApproval,
  waitForRun,
} from "./workflow-helpers";

const CHANNEL = "C0GENERAL0";

async function getApproval(ctx: ScenarioContext, id: string): Promise<Record<string, unknown>> {
  const response = await ctx.api("GET", `/api/approval-requests/${id}`);
  expectStatus(response, [200], `read approval ${id}`);
  return asRecord(asRecord(response.json).approvalRequest);
}

/** The pending card for `title`, once the HITL step has posted it. */
async function waitForCard(
  ctx: ScenarioContext,
  title: string,
  channel = CHANNEL,
): Promise<{ ts: string; raw: string }> {
  const card = await ctx.slack.waitForMessage(
    (message) => message.channel === channel && JSON.stringify(message).includes(title),
    { timeoutMs: 15_000 },
  );
  return { ts: card.ts, raw: JSON.stringify(card) };
}

async function waitForEphemeral(
  ctx: ScenarioContext,
  slackUserId: string,
  pattern: RegExp,
  label: string,
  /** Only ephemerals posted after this many. */
  after: number,
  channel = CHANNEL,
): Promise<void> {
  const seen = await pollUntil(
    () =>
      ctx.slack
        .ephemeralMessages(channel)
        .slice(after)
        .some((m) => JSON.stringify(m).includes(slackUserId) && pattern.test(m.text ?? "")),
    15_000,
  );
  expect(
    seen,
    `${label}: no ephemeral matching ${pattern} for ${slackUserId}: ${JSON.stringify(
      ctx.slack.ephemeralMessages(channel).slice(-5),
    ).slice(0, 1500)}`,
  );
}

async function waitForCardOutcome(
  ctx: ScenarioContext,
  ts: string,
  outcome: RegExp,
  label: string,
  channel = CHANNEL,
): Promise<void> {
  const current = () => JSON.stringify(ctx.slack.messages(channel).find((m) => m.ts === ts) ?? {});
  const updated = await pollUntil(
    () => outcome.test(current()) && !current().includes("hitl_answer:"),
    15_000,
  );
  expect(updated, `${label}: card ${ts} not edited to ${outcome}: ${current().slice(0, 1500)}`);
}

/**
 * Inline approval buttons on the Slack card: a linked approver resolves the run
 * with one click, an unlinked or suspended user is refused and nothing changes, a click on a
 * resolved request (twice, or after a dashboard answer) only re-renders, and
 * Deny opens a modal whose reason is stored.
 *
 * The Approve leg posts into its own channel and marks the card for the Slack visuals:
 * the thread frames show the card with its buttons, then the approved card, and the desktop
 * view shows the refusals and the "already approved" reply next to it.
 */
export const slackApprovalButtons: Scenario = {
  name: "slack-approval-buttons",
  // Next to workflow-approvals (340), on the default Socket Mode Slack mock.
  order: 340.5,
  groups: ["visuals-v2"],
  async run(ctx) {
    const tag = ctx.nonce
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8);
    const approverSlackId = `U0APR${tag}`;
    const strangerSlackId = `U0STR${tag}`;
    ctx.slack.addUser({ id: approverSlackId, name: `approver-${tag.toLowerCase()}` });
    ctx.slack.addUser({ id: strangerSlackId, name: `stranger-${tag.toLowerCase()}` });
    const titleOnlySlackId = `U0TIT${tag}`;
    ctx.slack.addUser({ id: titleOnlySlackId, name: `title-only-${tag.toLowerCase()}` });
    const suspendedSlackId = `U0SUS${tag}`;
    ctx.slack.addUser({ id: suspendedSlackId, name: `suspended-${tag.toLowerCase()}` });
    ctx.slack.invite(CHANNEL, [approverSlackId, strangerSlackId, suspendedSlackId]);
    // The Approve leg's own channel, so its rendered preview holds only this card's story.
    const approveChannel = ctx.slack.addChannel({
      id: `C0APR${tag}`,
      name: `approvals-${tag.toLowerCase()}`,
      members: [approverSlackId, strangerSlackId, suspendedSlackId, titleOnlySlackId],
    }).id;

    const created = await ctx.api("POST", "/api/users", {
      body: {
        name: `Inline Approver ${ctx.nonce}`,
        email: `inline-approver-${ctx.nonce}@example.com`,
        identities: [{ kind: "slack", externalId: approverSlackId }],
      },
    });
    expectStatus(created, [200, 201], "create the linked approver");
    const approverUserId = asString(asRecord(asRecord(created.json).user).id, "approver id");
    const approverRole = `inline-approver-${ctx.nonce}`;
    expectStatus(
      await ctx.api("POST", "/api/rbac/roles", {
        body: { name: approverRole, areas: { approvals: "manage" }, sections: ["approvals"] },
      }),
      [201],
      "create custom approval role",
    );
    const titleOnly = await ctx.api("POST", "/api/users", {
      body: {
        name: `Title Only ${ctx.nonce}`,
        title: approverRole,
        identities: [{ kind: "slack", externalId: titleOnlySlackId }],
      },
    });
    expectStatus(titleOnly, [200], "create linked user with only the matching title");
    const titleOnlyId = asString(asRecord(asRecord(titleOnly.json).user).id, "title-only id");
    expectStatus(
      await ctx.api("PUT", `/api/users/${titleOnlyId}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "give the title-only user approval.respond through admin",
    );
    expectStatus(
      await ctx.api("PUT", `/api/users/${approverUserId}/roles`, {
        body: { roles: [approverRole] },
      }),
      [200],
      "assign the custom approval role",
    );
    const suspended = await ctx.api("POST", "/api/users", {
      body: {
        name: `Suspended Approver ${ctx.nonce}`,
        email: `suspended-approver-${ctx.nonce}@example.com`,
        status: "suspended",
        identities: [{ kind: "slack", externalId: suspendedSlackId }],
      },
    });
    expectStatus(suspended, [200, 201], "create the suspended linked user");

    const workerId = await registerWorker(ctx, "inline-appr");
    const workflow = (title: string, questions: unknown[], target = CHANNEL) => ({
      nodes: [
        {
          id: "ask",
          type: "human-in-the-loop",
          config: {
            title,
            questions,
            approvers: {
              policy: "any",
              ...(target === approveChannel && { roles: [approverRole] }),
            },
            notifications: [{ channel: "slack", target }],
          },
          next: { approved: "yes", rejected: "no", timeout: "no" },
        },
        { id: "yes", type: "script", config: { runtime: "bash", script: "echo yes" } },
        { id: "no", type: "script", config: { runtime: "bash", script: "echo no" } },
      ],
    });
    const ship = [{ id: "ship", type: "approval", label: "Ship it?" }];

    // ── Approve: refused for an unlinked user, then one click resolves ────────
    const approveTitle = `Inline approve ${ctx.nonce}`;
    const approveId = await createWorkflow(
      ctx,
      "inline-approve",
      workflow(approveTitle, ship, approveChannel),
      {},
      workerId,
    );
    const approveRun = await triggerWorkflow(ctx, approveId, {}, { agentId: workerId });
    const approval = await waitForApproval(ctx, approveRun.runId);
    const approvalId = String(approval.id);
    const card = await waitForCard(ctx, approveTitle, approveChannel);
    ctx.markThread("approve", approveChannel, card.ts);
    expect(
      card.raw.includes('"hitl_answer:y"') &&
        card.raw.includes('"hitl_answer:n"') &&
        card.raw.includes(`/approval-requests/${approvalId}`),
      `the card has Approve, Deny and the dashboard link: ${card.raw.slice(0, 1500)}`,
    );

    const seen0 = ctx.slack.ephemeralMessages(approveChannel).length;
    await ctx.slack.clickButton({
      channel: approveChannel,
      ts: card.ts,
      action_id: "hitl_answer:y",
      value: approvalId,
      user: strangerSlackId,
    });
    await waitForEphemeral(
      ctx,
      strangerSlackId,
      /not linked/,
      "unlinked click",
      seen0,
      approveChannel,
    );
    expect(
      (await getApproval(ctx, approvalId)).status === "pending",
      "an unlinked click changes nothing",
    );

    // A linked but suspended user is refused like any credential of theirs.
    const seen1 = ctx.slack.ephemeralMessages(approveChannel).length;
    await ctx.slack.clickButton({
      channel: approveChannel,
      ts: card.ts,
      action_id: "hitl_answer:y",
      value: approvalId,
      user: suspendedSlackId,
    });
    await waitForEphemeral(
      ctx,
      suspendedSlackId,
      /not allowed/,
      "suspended click",
      seen1,
      approveChannel,
    );
    expect(
      (await getApproval(ctx, approvalId)).status === "pending",
      "a suspended user's click changes nothing",
    );

    const seenTitleOnly = ctx.slack.ephemeralMessages(approveChannel).length;
    await ctx.slack.clickButton({
      channel: approveChannel,
      ts: card.ts,
      action_id: "hitl_answer:y",
      value: approvalId,
      user: titleOnlySlackId,
    });
    await waitForEphemeral(
      ctx,
      titleOnlySlackId,
      /not one of/,
      "matching title only",
      seenTitleOnly,
      approveChannel,
    );
    expect(
      (await getApproval(ctx, approvalId)).status === "pending",
      "the title-only click changes nothing",
    );

    await ctx.slack.clickButton({
      channel: approveChannel,
      ts: card.ts,
      action_id: "hitl_answer:y",
      value: approvalId,
      user: approverSlackId,
    });
    const approved = await waitForRun(ctx, approveRun.runId, "completed", 30_000, "inline approve");
    expect(stepOf(approved, "ask").nextPort === "approved", "the click routed on approved");
    const approvedRow = await getApproval(ctx, approvalId);
    const vote = asRecords(approvedRow, "approvals")[0] ?? {};
    expect(
      approvedRow.status === "approved" &&
        approvedRow.resolvedBy === approverUserId &&
        vote.responder === approverUserId &&
        asRecord(vote.via).channel === "slack" &&
        asRecord(vote.via).platformUserId === approverSlackId,
      `the vote records the mapped user and the Slack clicker: ${JSON.stringify(approvedRow)}`,
    );
    await waitForCardOutcome(ctx, card.ts, /Approved/, "approved card", approveChannel);

    // A second click on the resolved request only re-renders.
    const seen2 = ctx.slack.ephemeralMessages(approveChannel).length;
    await ctx.slack.clickButton({
      channel: approveChannel,
      ts: card.ts,
      action_id: "hitl_answer:n",
      value: approvalId,
      user: approverSlackId,
    });
    await waitForEphemeral(
      ctx,
      approverSlackId,
      /already approved/,
      "double click",
      seen2,
      approveChannel,
    );
    expect(
      (await getApproval(ctx, approvalId)).status === "approved",
      "a late Deny does not flip an approved request",
    );

    // ── Deny: the modal's reason is stored on the answer ─────────────────────
    const denyTitle = `Inline deny ${ctx.nonce}`;
    const denyId = await createWorkflow(
      ctx,
      "inline-deny",
      workflow(denyTitle, ship),
      {},
      workerId,
    );
    const denyRun = await triggerWorkflow(ctx, denyId, {}, { agentId: workerId });
    const denial = await waitForApproval(ctx, denyRun.runId);
    const denyCard = await waitForCard(ctx, denyTitle);
    await ctx.slack.clickButton({
      channel: CHANNEL,
      ts: denyCard.ts,
      action_id: "hitl_answer:n",
      value: String(denial.id),
      user: approverSlackId,
    });
    const opened = await pollUntil(() => ctx.slack.apiCalls("views.open").length > 0, 15_000);
    expect(opened, "Deny opens the reason modal");
    await ctx.slack.submitView({
      callback_id: "hitl_answer_modal",
      user: approverSlackId,
      values: { answer: { text: { type: "plain_text_input", value: "too risky" } } },
    });
    const denied = await waitForRun(ctx, denyRun.runId, "completed", 30_000, "inline deny");
    expect(stepOf(denied, "ask").nextPort === "rejected", "the modal routed on rejected");
    const deniedRow = await getApproval(ctx, String(denial.id));
    expect(
      deniedRow.status === "rejected" &&
        JSON.stringify(asRecord(deniedRow.responses).ship) ===
          JSON.stringify({ approved: false, comment: "too risky" }),
      `the reason is stored: ${JSON.stringify(deniedRow.responses)}`,
    );
    await waitForCardOutcome(ctx, denyCard.ts, /Rejected/, "rejected card");

    // ── Other: a single-select with allowOther takes a typed answer ──────────
    const otherTitle = `Inline other ${ctx.nonce}`;
    const otherId = await createWorkflow(
      ctx,
      "inline-other",
      workflow(otherTitle, [
        {
          id: "env",
          type: "single-select",
          label: "Where?",
          options: [
            { value: "staging", label: "Staging" },
            { value: "prod", label: "Production" },
          ],
          allowOther: true,
        },
      ]),
      {},
      workerId,
    );
    const otherRun = await triggerWorkflow(ctx, otherId, {}, { agentId: workerId });
    const otherAsk = await waitForApproval(ctx, otherRun.runId);
    const otherCard = await waitForCard(ctx, otherTitle);
    ctx.markThread("other", CHANNEL, otherCard.ts);
    expect(
      otherCard.raw.includes('"hitl_answer:0"') &&
        otherCard.raw.includes('"hitl_answer:1"') &&
        otherCard.raw.includes('"hitl_answer:o"') &&
        otherCard.raw.includes("Other…"),
      `the card offers both options and Other: ${otherCard.raw.slice(0, 1500)}`,
    );
    const viewsBefore = ctx.slack.apiCalls("views.open").length;
    await ctx.slack.clickButton({
      channel: CHANNEL,
      ts: otherCard.ts,
      action_id: "hitl_answer:o",
      value: String(otherAsk.id),
      user: approverSlackId,
    });
    expect(
      await pollUntil(() => ctx.slack.apiCalls("views.open").length > viewsBefore, 15_000),
      "Other opens the answer modal",
    );
    await ctx.slack.submitView({
      callback_id: "hitl_answer_modal",
      user: approverSlackId,
      values: { answer: { text: { type: "plain_text_input", value: "  the canary pool " } } },
    });
    await waitForRun(ctx, otherRun.runId, "completed", 30_000, "inline other");
    const otherRow = await getApproval(ctx, String(otherAsk.id));
    expect(
      asRecord(otherRow.responses).env === "the canary pool",
      `the typed answer is stored as the value: ${JSON.stringify(otherRow.responses)}`,
    );

    // ── Other on a multi-select: a form with checkboxes plus one typed answer ─
    const pickOptions = [
      { value: "eu", label: "Europe" },
      { value: "us", label: "Americas" },
      { value: "ap", label: "Asia" },
    ];
    const multiTitle = `Inline multi ${ctx.nonce}`;
    const multiId = await createWorkflow(
      ctx,
      "inline-multi",
      workflow(multiTitle, [
        {
          id: "regions",
          type: "multi-select",
          label: "Which regions?",
          options: pickOptions,
          minSelections: 2,
          allowOther: true,
        },
      ]),
      {},
      workerId,
    );
    const multiRun = await triggerWorkflow(ctx, multiId, {}, { agentId: workerId });
    const multiAsk = await waitForApproval(ctx, multiRun.runId);
    const multiCard = await waitForCard(ctx, multiTitle);
    ctx.markThread("multi-other", CHANNEL, multiCard.ts);
    expect(
      multiCard.raw.includes('"hitl_answer:m"') && multiCard.raw.includes("Answer…"),
      `the card offers the multi-select form: ${multiCard.raw.slice(0, 1500)}`,
    );
    const multiViews = ctx.slack.apiCalls("views.open").length;
    await ctx.slack.clickButton({
      channel: CHANNEL,
      ts: multiCard.ts,
      action_id: "hitl_answer:m",
      value: String(multiAsk.id),
      user: approverSlackId,
    });
    expect(
      await pollUntil(() => ctx.slack.apiCalls("views.open").length > multiViews, 15_000),
      "Answer… opens the form",
    );
    const formView = JSON.stringify(ctx.slack.apiCalls("views.open").at(-1)?.args ?? {});
    expect(
      formView.includes('"checkboxes"') &&
        formView.includes("Asia") &&
        formView.includes('"Other"'),
      `the form has the options as checkboxes and an Other field: ${formView.slice(0, 1500)}`,
    );
    await ctx.slack.submitView({
      callback_id: "hitl_answer_modal",
      user: approverSlackId,
      values: {
        picks: {
          options: {
            type: "checkboxes",
            selected_options: [{ value: "0" }, { value: "2" }],
          },
        },
        answer: { text: { type: "plain_text_input", value: " Antarctica " } },
      },
    });
    await waitForRun(ctx, multiRun.runId, "completed", 30_000, "inline multi");
    const multiRow = await getApproval(ctx, String(multiAsk.id));
    expect(
      JSON.stringify(asRecord(multiRow.responses).regions) === '["eu","ap","Antarctica"]',
      `the checked options plus the typed answer are stored: ${JSON.stringify(multiRow.responses)}`,
    );

    // A multi-select without Other keeps the dashboard-only card.
    const plainTitle = `Inline plain multi ${ctx.nonce}`;
    const plainId = await createWorkflow(
      ctx,
      "inline-plain-multi",
      workflow(plainTitle, [
        { id: "regions", type: "multi-select", label: "Which regions?", options: pickOptions },
      ]),
      {},
      workerId,
    );
    const plainRun = await triggerWorkflow(ctx, plainId, {}, { agentId: workerId });
    const plainAsk = await waitForApproval(ctx, plainRun.runId);
    const plainCard = await waitForCard(ctx, plainTitle);
    expect(
      !plainCard.raw.includes("hitl_answer:"),
      `a multi-select without Other has no inline buttons: ${plainCard.raw.slice(0, 1500)}`,
    );
    await respondApproval(ctx, String(plainAsk.id), { regions: ["eu"] });
    await waitForRun(ctx, plainRun.runId, "completed", 30_000, "plain multi");

    // ── Complex request: dashboard only; a click after a UI answer re-renders ─
    const formTitle = `Inline form ${ctx.nonce}`;
    const formId = await createWorkflow(
      ctx,
      "inline-form",
      workflow(formTitle, [...ship, { id: "note", type: "text", label: "Note", required: false }]),
      {},
      workerId,
    );
    const formRun = await triggerWorkflow(ctx, formId, {}, { agentId: workerId });
    const form = await waitForApproval(ctx, formRun.runId);
    const formCard = await waitForCard(ctx, formTitle);
    expect(
      !formCard.raw.includes("hitl_answer:"),
      `a two-question card has no inline buttons: ${formCard.raw.slice(0, 1500)}`,
    );
    await respondApproval(ctx, String(form.id), { ship: { approved: true } });
    await waitForRun(ctx, formRun.runId, "completed", 30_000, "dashboard answer");
    const seen4 = ctx.slack.ephemeralMessages(CHANNEL).length;
    await ctx.slack.clickButton({
      channel: CHANNEL,
      ts: formCard.ts,
      action_id: "hitl_answer:n",
      value: String(form.id),
      user: approverSlackId,
    });
    await waitForEphemeral(
      ctx,
      approverSlackId,
      /already approved/,
      "click after a UI answer",
      seen4,
    );
    expect(
      (await getApproval(ctx, String(form.id))).status === "approved",
      "a click after the dashboard answer changes nothing",
    );
  },
};
