import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import {
  type ChatButton,
  type ChatMessage,
  type ChatPlatform,
  startChatFake,
} from "../mocks/chat-platforms";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
  createUser,
  deleteConfig,
  expectToolOk,
  putConfig,
  registerAgent,
  reloadConfig,
} from "./platform-helpers";
import {
  createWorkflow,
  registerWorker,
  respondApproval,
  stepOf,
  triggerWorkflow,
  type WorkflowDef,
  waitForApproval,
  waitForRun,
} from "./workflow-helpers";

/**
 * Inline approval buttons on Discord and Teams, through the real adapters and webhook routes
 * against `mocks/chat-platforms.ts`. The card has the answer buttons and an "Open in UI" link. An
 * unlinked person and a linked person who is not an approver change nothing, and only they see
 * why. A linked approver's click resolves the run, Deny without a reason. The card shows the
 * outcome after a click and after a dashboard answer, and a late click changes nothing. A text
 * question has the link only. A non-lead agent cannot send a card, over REST or from a workflow.
 * An agent's `request-human-input` posts its card in the thread its task came from, never in the
 * thread of another agent's task, and only the task's requester may answer it there.
 */
async function approvalButtons(ctx: ScenarioContext, platform: ChatPlatform): Promise<void> {
  const origin = asString(
    asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}"))[platform],
    `${platform} fake origin`,
  );
  const fake = await startChatFake(platform, {
    port: Number(new URL(origin).port),
    webhookToken: ctx.sutEnv.CHAT_SDK_E2E_WEBHOOK_TOKEN ?? "",
  });
  const seen = () => JSON.stringify(fake.messages).slice(-1500);
  const notification = { channel: platform, target: fake.threadId };
  const shipIt = [{ id: "ship", type: "approval", label: "Ship it?" }];

  const getApproval = async (id: string) => {
    const response = await ctx.api("GET", `/api/approval-requests/${id}`);
    expectStatus(response, [200], `read approval ${id}`);
    return asRecord(asRecord(response.json).approvalRequest);
  };
  const expectPending = async (id: string, label: string) => {
    const { status, approvals } = await getApproval(id);
    expect(
      status === "pending" && !(Array.isArray(approvals) && approvals.length > 0),
      `${label} leaves the request pending: ${status} ${JSON.stringify(approvals)}`,
    );
  };
  /** The posted card that carries `text`, once the request has stored its message id. */
  const cardFor = async (text: string, requestId: string): Promise<ChatMessage> => {
    let card: ChatMessage | undefined;
    const ready = await pollUntil(async () => {
      card = fake.messages.find((m) => m.text.includes(text));
      const { notificationChannels } = await getApproval(requestId);
      return (
        card !== undefined &&
        Array.isArray(notificationChannels) &&
        notificationChannels.some((n) => asRecord(n).messageId === card?.id)
      );
    }, 15_000);
    expect(ready && card, `${platform} card "${text}" is posted and stored: ${seen()}`);
    const link = card.buttons.find((b) => b.label === "Open in UI");
    expect(
      link?.url?.endsWith(`/approval-requests/${requestId}`),
      `the card links to the dashboard: ${JSON.stringify(card.buttons)}`,
    );
    return card;
  };
  const answerLabels = (card: ChatMessage) =>
    card.buttons.filter((b) => !b.url).map((b) => b.label);
  const buttonOf = (card: ChatMessage, label: string): ChatButton => {
    const button = card.buttons.find((b) => b.label === label);
    expect(button, `the card has a ${label} button: ${JSON.stringify(card.buttons)}`);
    return button;
  };
  const press = async (card: ChatMessage, button: ChatButton, userId: string) => {
    const { rawBody, headers } = await fake.press(card, button, userId);
    const response = await ctx.api("POST", `/api/integrations/chat/${platform}/webhook`, {
      apiKey: null,
      rawBody,
      headers: { ...headers, "content-type": "application/json" },
    });
    expectStatus(response, [200], `${platform} accepts the click`);
  };
  /** The click was handled: a message with the reason reached `userId`, and nobody else. */
  const expectRefusal = async (userId: string, reason: RegExp) =>
    expect(
      await pollUntil(
        () => fake.messages.some((m) => m.to === userId && reason.test(m.text)),
        15_000,
      ),
      `${userId} is told ${reason}: ${seen()}`,
    );
  const expectOutcome = async (card: ChatMessage, outcome: string) =>
    expect(
      await pollUntil(
        () => card.edited && card.text.includes(outcome) && answerLabels(card).length === 0,
        15_000,
      ),
      `the card shows ${outcome} with no answer buttons: ${JSON.stringify(card)}`,
    );

  const linkedUser = async (name: string, externalId: string) => {
    const user = await createUser(ctx, `${platform} ${name}`, {
      email: `${platform}-${name}-${ctx.nonce}@example.com`,
      identities: [{ kind: platform, externalId }],
    });
    // Admins may answer approvals; only the first user a fresh API sees is made one.
    expectStatus(
      await ctx.api("PUT", `/api/users/${user.id}/roles`, { body: { roles: ["admin"] } }),
      [200],
      `make ${name} an admin`,
    );
    return { id: user.id, externalId };
  };

  let configId: string | undefined;
  try {
    const config = await putConfig(ctx, {
      key: "CHAT_SDK_ADAPTERS",
      value: JSON.stringify({ [platform]: fake.adapter }),
    });
    configId = asString(config.id, "adapter config id");
    await reloadConfig(ctx);

    const person = (n: number) =>
      platform === "discord" ? `70000000000000000${n}` : `29:user-${n}`;
    const approver = await linkedUser("approver", person(1));
    const bystander = await linkedUser("bystander", person(2));
    const stranger = person(3);
    const leadId = await registerAgent(ctx, `${platform}-approval-lead`, { lead: true });
    const workerId = await registerWorker(ctx, `${platform}-approval-worker`);

    const workflow = (title: string): WorkflowDef => ({
      nodes: [
        {
          id: "ask",
          type: "human-in-the-loop",
          config: {
            title,
            questions: shipIt,
            approvers: { users: [approver.id], policy: "any" },
            notifications: [notification],
          },
          next: { approved: "yes", rejected: "no", timeout: "no" },
        },
        { id: "yes", type: "script", config: { runtime: "bash", script: "echo yes" } },
        { id: "no", type: "script", config: { runtime: "bash", script: "echo no" } },
      ],
    });
    const createRequest = (agentId: string, title: string, questions: unknown[]) =>
      ctx.api("POST", "/api/approval-requests", {
        agentId,
        body: { title, questions, approvers: { policy: "any" }, notifications: [notification] },
      });

    // Both entry points refuse an author without integration.chat.post, and nothing is sent.
    expectStatus(
      await createRequest(workerId, `${platform} denied ${ctx.nonce}`, shipIt),
      [403],
      "a worker's REST request with a chat card",
    );
    const deniedId = await createWorkflow(
      ctx,
      `${platform}-denied`,
      workflow(`${platform} denied ${ctx.nonce}`),
      {},
      workerId,
    );
    const deniedRun = await triggerWorkflow(ctx, deniedId, {}, { agentId: workerId });
    const failed = await waitForRun(ctx, deniedRun.runId, "failed", 30_000, "a worker's workflow");
    expect(
      JSON.stringify(stepOf(failed, "ask")).includes("integration.chat.post"),
      `the step names the missing verb: ${JSON.stringify(stepOf(failed, "ask")).slice(0, 1500)}`,
    );
    expect(fake.messages.length === 0, `a refused author sends no card: ${seen()}`);

    for (const [label, status] of [
      ["Approve", "approved"],
      ["Deny", "rejected"],
    ] as const) {
      const title = `${platform} ${label} ${ctx.nonce}`;
      const workflowId = await createWorkflow(
        ctx,
        `${platform}-${status}`,
        workflow(title),
        {},
        leadId,
      );
      const run = await triggerWorkflow(ctx, workflowId, {}, { agentId: leadId });
      const id = asString((await waitForApproval(ctx, run.runId)).id, "approval id");
      const card = await cardFor(title, id);
      expect(
        answerLabels(card).join() === "Approve,Deny" && card.text.includes("Ship it?"),
        `the card has both answers and the question: ${JSON.stringify(card)}`,
      );
      const button = buttonOf(card, label);

      if (label === "Approve") {
        await press(card, button, stranger);
        await expectRefusal(stranger, /not linked to a swarm user/);
        await expectPending(id, "an unlinked click");
        await press(card, button, bystander.externalId);
        await expectRefusal(bystander.externalId, /not one of this request's approvers/);
        await expectPending(id, "a linked person who is not an approver");
      }

      await press(card, button, approver.externalId);
      const done = await waitForRun(ctx, run.runId, "completed", 30_000, `${platform} ${label}`);
      expect(stepOf(done, "ask").nextPort === status, `${label} routes the run on ${status}`);
      const row = await getApproval(id);
      const vote = asRecords(row, "approvals")[0] ?? {};
      expect(
        row.status === status &&
          row.resolvedBy === approver.id &&
          asRecord(vote.via).channel === platform &&
          asRecord(vote.via).platformUserId === approver.externalId,
        `the vote records the person and the ${platform} account: ${JSON.stringify(row)}`,
      );
      await expectOutcome(card, label === "Approve" ? "Approved" : "Rejected");

      // Someone whose screen still shows the old card.
      await press(card, button, approver.externalId);
      await expectRefusal(approver.externalId, new RegExp(`already ${status}`));
      expect(
        JSON.stringify((await getApproval(id)).approvals) === JSON.stringify(row.approvals),
        "a late click adds no vote",
      );
    }

    // A dashboard answer also updates the card. Texts over Discord's limits are cut, not refused.
    const option = "Release to every customer ".repeat(5);
    const chosen = await createRequest(
      leadId,
      `${platform} select ${ctx.nonce} `.padEnd(400, "x"),
      [
        {
          id: "pick",
          type: "single-select",
          label: "Which? ".repeat(700),
          options: [
            { value: "all", label: option },
            { value: "none", label: "None" },
          ],
        },
      ],
    );
    expectStatus(chosen, [201], "create a select request");
    const chosenId = asString(asRecord(asRecord(chosen.json).approvalRequest).id, "select id");
    const chosenCard = await cardFor(`${platform} select ${ctx.nonce}`, chosenId);
    expect(
      answerLabels(chosenCard)[0]?.startsWith("Release to every") &&
        answerLabels(chosenCard)[1] === "None",
      `one button per option: ${JSON.stringify(chosenCard.buttons)}`,
    );
    const stale = buttonOf(chosenCard, "None");
    await respondApproval(ctx, chosenId, { pick: "all" });
    await expectOutcome(chosenCard, "Approved");
    const resolvedRow = JSON.stringify((await getApproval(chosenId)).approvals);
    await press(chosenCard, stale, bystander.externalId);
    await expectRefusal(bystander.externalId, /already approved/);
    expect(
      JSON.stringify((await getApproval(chosenId)).approvals) === resolvedRow,
      "a click after a dashboard answer adds no vote",
    );

    const text = await createRequest(leadId, `${platform} text ${ctx.nonce}`, [
      { id: "note", type: "text", label: "Release note" },
    ]);
    expectStatus(text, [201], "create a text request");
    const textId = asString(asRecord(asRecord(text.json).approvalRequest).id, "text id");
    const textCard = await cardFor(`${platform} text ${ctx.nonce}`, textId);
    expect(answerLabels(textCard).length === 0, "a text question has only the dashboard link");
    await respondApproval(ctx, textId, { note: "Ship today" });
    await expectOutcome(textCard, "Approved");

    // An agent's request-human-input, from a task that came from this chat thread.
    const [adapter, ...rest] = fake.threadId.split(":");
    const task = await ctx.api("POST", "/api/tasks", {
      agentId: leadId,
      body: {
        task: `${platform} ask ${ctx.nonce}`,
        agentId: leadId,
        routingReason: "human_pinned",
        source: "chat",
        contextKey: `task:chat-sdk:${adapter}:${encodeURIComponent(rest.join(":"))}`,
        requestedByUserId: approver.id,
      },
    });
    expectStatus(task, [201], "create the asking task");
    const taskId = asString(asRecord(task.json).id, "asking task id");
    // A worker that names the lead's task gets a request, but not on that task or in its thread.
    const foreignTitle = `${platform} foreign ask ${ctx.nonce}`;
    const foreign = expectToolOk(
      await callTool(
        await ctx.connectMcp(workerId, { headers: { "X-Source-Task-ID": taskId } }),
        "request-human-input",
        { title: foreignTitle, questions: shipIt },
      ),
      "request-human-input that names another agent's task",
    );
    const foreignId = asString(foreign.data.requestId, "foreign request id");
    const { sourceTaskId } = await getApproval(foreignId);
    expect(
      sourceTaskId !== taskId,
      `the request is not attached to another agent's task: ${sourceTaskId}`,
    );

    const session = await ctx.connectMcp(leadId, { headers: { "X-Source-Task-ID": taskId } });
    const askTitle = `${platform} agent asks ${ctx.nonce}`;
    const asked = expectToolOk(
      await callTool(session, "request-human-input", { title: askTitle, questions: shipIt }),
      "request-human-input from a chat task",
    );
    const askId = asString(asked.data.requestId, "agent request id");
    const askCard = await cardFor(askTitle, askId);
    const approve = buttonOf(askCard, "Approve");
    await press(askCard, approve, bystander.externalId);
    await expectRefusal(bystander.externalId, /Only the person who asked/);
    await expectPending(askId, "a click by someone other than the requester");
    await press(askCard, approve, approver.externalId);
    await expectOutcome(askCard, "Approved");
    expect(
      (await getApproval(askId)).resolvedBy === approver.id,
      "the requester's click resolves the agent's request",
    );

    expect(
      !fake.messages.some((m) => m.text.includes(foreignTitle)),
      `a worker cannot post a card in another agent's thread: ${seen()}`,
    );

    // Every refusal went to its reader; the channel only ever got the cards.
    expect(
      fake.messages.every((m) => m.buttons.length > 0 || m.to.startsWith(person(1).slice(0, -1))),
      `no refusal is posted in the channel: ${seen()}`,
    );
  } finally {
    try {
      if (configId) {
        await deleteConfig(ctx, configId);
        await reloadConfig(ctx);
      }
    } finally {
      fake.stop();
    }
  }
}

export const discordApprovalButtons: Scenario = {
  name: "discord-approval-buttons",
  order: 651.91,
  run: (ctx) => approvalButtons(ctx, "discord"),
};

export const teamsApprovalButtons: Scenario = {
  name: "teams-approval-buttons",
  order: 651.92,
  run: (ctx) => approvalButtons(ctx, "teams"),
};
