import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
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

type Call = { method: string; body: Record<string, unknown> };

async function getApproval(ctx: ScenarioContext, id: string): Promise<Record<string, unknown>> {
  const response = await ctx.api("GET", `/api/approval-requests/${id}`);
  expectStatus(response, [200], `read approval ${id}`);
  return asRecord(asRecord(response.json).approvalRequest);
}

/**
 * Inline approval buttons on Telegram: the HITL card goes out with an inline
 * keyboard, an unlinked clicker changes nothing, a linked approver resolves the
 * run with one click, and the card is edited to the outcome with its keyboard
 * removed. A late click leaves the decision as it was. A workflow written by a
 * non-lead agent may not post a Telegram card: its step fails and the bot sends
 * nothing. An agent's `request-human-input` from a Telegram task posts the same
 * card in that chat, and only the task's requester may answer it there.
 */
export const telegramApprovalButtons: Scenario = {
  name: "telegram-approval-buttons",
  // After platform-chat-sdk (651), which stops its own mock on the same port.
  order: 651.5,
  async run(ctx) {
    const chatId = `-${Number.parseInt(ctx.nonce.slice(0, 8), 16)}`;
    const approverTelegramId = String(7_000_000 + Number.parseInt(ctx.nonce.slice(0, 4), 16));
    const strangerTelegramId = String(Number(approverTelegramId) + 1);
    const secretToken = `telegram-webhook-${crypto.randomUUID()}`;
    const origin = asString(
      asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}")).telegram,
      "Telegram mock origin",
    );
    const calls: Call[] = [];
    let nextMessageId = 5000;
    const bot = { id: 4243, is_bot: true, first_name: "Swarm", username: "swarm_e2e_bot" };
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(origin).port),
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const body = asRecord(await request.json().catch(() => ({})));
        calls.push({ method, body });
        if (method === "getMe") return Response.json({ ok: true, result: bot });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
        // The relay posts answers with sendRichMessage, Bot API 10.1.
        if (
          method === "sendMessage" ||
          method === "sendRichMessage" ||
          method === "editMessageText"
        ) {
          return Response.json({
            ok: true,
            result: {
              message_id: method === "editMessageText" ? body.message_id : ++nextMessageId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: body.chat_id, type: "group" },
              from: bot,
              text: body.text,
            },
          });
        }
        return Response.json({ ok: true, result: true });
      },
    });
    const created = await ctx.api("POST", "/api/users", {
      body: {
        name: `Telegram Approver ${ctx.nonce}`,
        email: `tg-approver-${ctx.nonce}@example.com`,
        identities: [{ kind: "telegram", externalId: approverTelegramId }],
      },
    });
    expectStatus(created, [200, 201], "create the linked approver");
    const approverUserId = asString(asRecord(asRecord(created.json).user).id, "approver id");
    // Only the first user a fresh API sees is made admin. In a shard another scenario got there first,
    // the click was refused ("not allowed to answer approval requests") and the run stayed waiting.
    expectStatus(
      await ctx.api("PUT", `/api/users/${approverUserId}/roles`, { body: { roles: ["admin"] } }),
      [200],
      "make the approver an admin",
    );

    let configId: string | undefined;
    try {
      configId = asString(
        (
          await putConfig(ctx, {
            key: "CHAT_SDK_ADAPTERS",
            value: JSON.stringify({
              telegram: {
                botToken: `telegram-bot-${crypto.randomUUID()}`,
                secretToken,
                mode: "webhook",
              },
            }),
          })
        ).id,
        "adapter config id",
      );
      await reloadConfig(ctx);

      const approvalWorkflow = (title: string): WorkflowDef => ({
        nodes: [
          {
            id: "ask",
            type: "human-in-the-loop",
            config: {
              title,
              questions: [{ id: "ship", type: "approval", label: "Ship it?" }],
              approvers: { policy: "any" },
              notifications: [{ channel: "telegram", target: chatId }],
            },
            next: { approved: "yes", rejected: "no", timeout: "no" },
          },
          { id: "yes", type: "script", config: { runtime: "bash", script: "echo yes" } },
          { id: "no", type: "script", config: { runtime: "bash", script: "echo no" } },
        ],
      });

      // A non-lead writer: the step fails before any approval or Telegram send.
      const deniedTitle = `Telegram denied ${ctx.nonce}`;
      const workerId = await registerWorker(ctx, "tg-appr");
      const deniedWorkflowId = await createWorkflow(
        ctx,
        "tg-denied",
        approvalWorkflow(deniedTitle),
        {},
        workerId,
      );
      const deniedRun = await triggerWorkflow(ctx, deniedWorkflowId, {}, { agentId: workerId });
      const failed = await waitForRun(ctx, deniedRun.runId, "failed", 30_000, "Telegram denied");
      expect(
        /integration\.chat\.post/.test(JSON.stringify(stepOf(failed, "ask"))),
        `the step names the missing verb: ${JSON.stringify(stepOf(failed, "ask")).slice(0, 1500)}`,
      );
      expect(
        !calls.some(
          (c) => c.method === "sendMessage" && JSON.stringify(c.body).includes(deniedTitle),
        ),
        "a non-lead workflow sends no Telegram card",
      );

      const title = `Telegram approve ${ctx.nonce}`;
      const leadId = await registerAgent(ctx, "tg-appr-lead", { lead: true });
      const workflowId = await createWorkflow(
        ctx,
        "tg-approve",
        approvalWorkflow(title),
        {},
        leadId,
      );
      const run = await triggerWorkflow(ctx, workflowId, {}, { agentId: leadId });
      const approval = await waitForApproval(ctx, run.runId);
      const approvalId = String(approval.id);

      let card: Call | undefined;
      const posted = await pollUntil(() => {
        card = calls.find(
          (c) => c.method === "sendMessage" && JSON.stringify(c.body).includes(title),
        );
        return card !== undefined;
      }, 15_000);
      expect(
        posted && card,
        `no Telegram card for ${title}: ${JSON.stringify(calls).slice(0, 1500)}`,
      );
      const keyboard = JSON.stringify(asRecord(card.body).reply_markup ?? {});
      expect(
        keyboard.includes("ha:y") &&
          keyboard.includes("ha:n") &&
          keyboard.includes(`/approval-requests/${approvalId}`),
        `the card has Approve, Deny and the dashboard link: ${keyboard.slice(0, 1500)}`,
      );
      // The mock sees sendMessage before the server persists the card's message id, so the id lands a beat later.
      let stored: Record<string, unknown> = {};
      const persisted = await pollUntil(async () => {
        stored = asRecords(await getApproval(ctx, approvalId), "notificationChannels")[0] ?? {};
        return typeof stored.messageId === "string";
      }, 15_000);
      expect(persisted, `the card's message id is stored: ${JSON.stringify(stored)}`);
      const messageId = asString(stored.messageId, "stored Telegram message id");
      const messageNumber = Number(messageId.split(":").at(-1));

      let updateId = Number.parseInt(ctx.nonce.slice(0, 6), 16);
      const click = async (fromId: string, choice: string) => {
        const response = await ctx.api("POST", "/api/integrations/chat/telegram/webhook", {
          headers: { "X-Telegram-Bot-Api-Secret-Token": secretToken },
          body: {
            update_id: ++updateId,
            callback_query: {
              id: `cq-${updateId}`,
              from: { id: Number(fromId), is_bot: false, first_name: "Clicker" },
              chat_instance: "e2e",
              message: {
                message_id: messageNumber,
                date: Math.floor(Date.now() / 1000),
                chat: { id: Number(chatId), type: "group" },
                text: title,
              },
              data: `chat:${JSON.stringify({ a: `ha:${choice}`, v: approvalId })}`,
            },
          },
        });
        expectStatus(response, [200], `Telegram callback from ${fromId}`);
      };

      await click(strangerTelegramId, "y");
      const answered = await pollUntil(
        () => calls.some((c) => c.method === "answerCallbackQuery"),
        15_000,
      );
      expect(answered, "the callback query is answered");
      // The stranger's refusal is sent before the approver clicks: nothing may have changed.
      await pollUntil(
        () =>
          calls.some(
            (c) => c.method === "sendMessage" && String(c.body.chat_id) === strangerTelegramId,
          ),
        5_000,
      );
      expect(
        (await getApproval(ctx, approvalId)).status === "pending",
        "an unlinked click changes nothing",
      );

      await click(approverTelegramId, "y");
      const done = await waitForRun(ctx, run.runId, "completed", 30_000, "Telegram approve");
      expect(stepOf(done, "ask").nextPort === "approved", "the click routed on approved");
      const row = await getApproval(ctx, approvalId);
      const vote = asRecords(row, "approvals")[0] ?? {};
      expect(
        row.resolvedBy === approverUserId &&
          asRecord(vote.via).channel === "telegram" &&
          asRecord(vote.via).platformUserId === approverTelegramId,
        `the vote records the mapped user and the Telegram clicker: ${JSON.stringify(row)}`,
      );
      const edited = await pollUntil(
        () =>
          calls.some(
            (c) =>
              c.method === "editMessageText" &&
              Number(c.body.message_id) === messageNumber &&
              /Approved/.test(JSON.stringify(c.body)) &&
              !JSON.stringify(c.body).includes("ha:"),
          ),
        15_000,
      );
      expect(
        edited,
        `the card is edited to the outcome without buttons: ${JSON.stringify(
          calls.filter((c) => c.method === "editMessageText"),
        ).slice(0, 1500)}`,
      );

      const answers = () => calls.filter((c) => c.method === "answerCallbackQuery").length;
      const before = answers();
      await click(approverTelegramId, "n");
      expect(await pollUntil(() => answers() > before, 15_000), "the late click is answered");
      expect(
        (await getApproval(ctx, approvalId)).status === "approved",
        "a late Deny does not flip an approved request",
      );

      // An agent's request-human-input from a Telegram task posts the same card in that chat.
      // Anyone in the group can click it, so only the task's requester may answer there:
      // another linked approver and a task with no known requester leave it pending.
      const requesterTelegramId = String(Number(approverTelegramId) + 2);
      const requesterCreated = await ctx.api("POST", "/api/users", {
        body: {
          name: `Telegram Requester ${ctx.nonce}`,
          email: `tg-requester-${ctx.nonce}@example.com`,
          identities: [{ kind: "telegram", externalId: requesterTelegramId }],
        },
      });
      expectStatus(requesterCreated, [200, 201], "create the linked requester");
      const requesterUserId = asString(
        asRecord(asRecord(requesterCreated.json).user).id,
        "requester id",
      );
      expectStatus(
        await ctx.api("PUT", `/api/users/${requesterUserId}/roles`, { body: { roles: ["admin"] } }),
        [200],
        "let the requester answer approvals",
      );

      const askTask = async (options: {
        contextKey?: string;
        requestedByUserId?: string;
        agentId?: string;
        creatorId?: string;
      }) => {
        const askerId = options.agentId ?? leadId;
        const task = await ctx.api("POST", "/api/tasks", {
          // Only a lead may bind a task to a chat thread, so a worker's ask is created by one.
          agentId: options.creatorId ?? askerId,
          body: {
            task: `Telegram ask ${ctx.nonce}`,
            agentId: askerId,
            routingReason: "human_pinned",
            ...(options.contextKey ? { source: "chat", contextKey: options.contextKey } : {}),
            ...(options.requestedByUserId ? { requestedByUserId: options.requestedByUserId } : {}),
          },
        });
        expectStatus(task, [201], "create the asking task");
        const taskId = asString(asRecord(task.json).id, "asking task id");
        const stored = asRecord((await ctx.api("GET", `/api/tasks/${taskId}`)).json);
        expect(
          (stored.requestedByUserId ?? undefined) === options.requestedByUserId,
          `the asking task's requester is ${options.requestedByUserId}: ${JSON.stringify(stored.requestedByUserId)}`,
        );
        const connection = await ctx.connectMcp(askerId, {
          headers: { "X-Source-Task-ID": taskId },
        });
        return (askTitle: string) =>
          callTool(connection, "request-human-input", {
            title: askTitle,
            questions: [{ id: "ok", type: "approval", label: "Go ahead?" }],
          });
      };
      const telegramContextKey = `task:chat-sdk:telegram:${encodeURIComponent(chatId)}`;

      /** Ask from a Telegram task, then read the posted card's Approve callback and message id. */
      const askOnTelegram = async (
        askTitle: string,
        options: { requestedByUserId?: string; agentId?: string; creatorId?: string },
      ) => {
        const ask = await askTask({ contextKey: telegramContextKey, ...options });
        const asked = expectToolOk(await ask(askTitle), "request-human-input from a Telegram task");
        const askId = asString(asked.data.requestId, "agent request id");
        let askCard: Call | undefined;
        expect(
          await pollUntil(() => {
            askCard = calls.find(
              (c) =>
                c.method === "sendMessage" &&
                String(c.body.chat_id) === chatId &&
                JSON.stringify(c.body).includes(askTitle),
            );
            return askCard !== undefined;
          }, 15_000),
          `no Telegram card for the agent's request: ${JSON.stringify(calls).slice(-1500)}`,
        );
        const markup = asRecord(asRecord(askCard?.body).reply_markup ?? {});
        const buttons = (Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : [])
          .flat()
          .map((button) => asRecord(button));
        const approve = buttons.find((button) =>
          String(button.callback_data ?? "").includes("ha:y"),
        );
        expect(
          approve !== undefined && JSON.stringify(markup).includes(`/approval-requests/${askId}`),
          `the agent's card has Approve and the dashboard link: ${JSON.stringify(markup).slice(0, 1500)}`,
        );
        let askStored: Record<string, unknown> = {};
        expect(
          await pollUntil(async () => {
            askStored = asRecords(await getApproval(ctx, askId), "notificationChannels")[0] ?? {};
            return typeof askStored.messageId === "string";
          }, 15_000),
          `the agent's card is stored on the request: ${JSON.stringify(askStored)}`,
        );
        return {
          askId,
          messageNumber: Number(asString(askStored.messageId, "id").split(":").at(-1)),
          approveData: asString(approve?.callback_data, "posted Approve callback data"),
        };
      };

      /** Press a posted button as `fromId`: the callback data is the card's own. */
      const press = async (
        fromId: string,
        card: { messageNumber: number; approveData: string },
        text: string,
      ) => {
        const update = ++updateId;
        expectStatus(
          await ctx.api("POST", "/api/integrations/chat/telegram/webhook", {
            headers: { "X-Telegram-Bot-Api-Secret-Token": secretToken },
            body: {
              update_id: update,
              callback_query: {
                id: `cq-${update}`,
                from: { id: Number(fromId), is_bot: false, first_name: "Clicker" },
                chat_instance: "e2e",
                message: {
                  message_id: card.messageNumber,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: Number(chatId), type: "group" },
                  text,
                },
                data: card.approveData,
              },
            },
          }),
          [200],
          `press Approve on the agent's card as ${fromId}`,
        );
      };
      /** The refusal DM to `toId` naming `reason`; it is sent once the click was handled. */
      const refusedTo = (toId: string, reason: RegExp) =>
        pollUntil(
          () =>
            calls.some(
              (c) =>
                c.method === "sendMessage" &&
                String(c.body.chat_id) === toId &&
                reason.test(String(c.body.text ?? "")),
            ),
          15_000,
        );

      const offChatTitle = `Not from Telegram ${ctx.nonce}`;
      expectToolOk(
        await (await askTask({ requestedByUserId: requesterUserId }))(offChatTitle),
        "request-human-input off chat",
      );

      const askTitle = `Agent asks on Telegram ${ctx.nonce}`;
      const askCard = await askOnTelegram(askTitle, { requestedByUserId: requesterUserId });
      // Another linked admin is not the requester: refused, nothing recorded.
      await press(approverTelegramId, askCard, askTitle);
      expect(
        await refusedTo(approverTelegramId, /Only the person who asked/),
        `another linked approver is refused: ${JSON.stringify(calls.slice(-4)).slice(0, 1500)}`,
      );
      const stillPending = await getApproval(ctx, askCard.askId);
      expect(
        stillPending.status === "pending" &&
          !(Array.isArray(stillPending.approvals) && stillPending.approvals.length > 0),
        `another linked approver's click leaves the request pending: ${JSON.stringify(stillPending)}`,
      );
      await press(requesterTelegramId, askCard, askTitle);
      expect(
        await pollUntil(
          async () => (await getApproval(ctx, askCard.askId)).status === "approved",
          15_000,
        ),
        "the requester's click resolves the agent's request",
      );
      const askRow = await getApproval(ctx, askCard.askId);
      expect(
        askRow.resolvedBy === requesterUserId,
        `the requester resolved it: ${JSON.stringify(askRow.resolvedBy)}`,
      );
      expect(
        await pollUntil(
          () =>
            calls.some(
              (c) =>
                c.method === "editMessageText" &&
                Number(c.body.message_id) === askCard.messageNumber &&
                /Approved/.test(JSON.stringify(c.body)),
            ),
          15_000,
        ),
        "the agent's card is edited to the outcome",
      );
      // The answer wakes the asking agent with a hitl-follow-up task on the same chat thread,
      // and the agent's reply to it reaches the chat, as Slack posts it in its thread. A worker
      // asks here, so the only tasks it can claim are its ask and that follow-up.
      const askerResponse = await ctx.api("POST", "/api/agents", {
        body: { name: `platform-tg-appr-asker-${ctx.nonce}`, role: "worker", status: "online" },
      });
      expectStatus(askerResponse, [201], "register the asking worker");
      const askerId = asString(asRecord(askerResponse.json).id, "asking worker id");
      const replyTitle = `Agent asks, then replies ${ctx.nonce}`;
      const replyCard = await askOnTelegram(replyTitle, {
        requestedByUserId: requesterUserId,
        agentId: askerId,
        creatorId: leadId,
      });
      await press(requesterTelegramId, replyCard, replyTitle);
      const sourceTaskId = ctx.db.get<{ sourceTaskId: string }>(
        sql`SELECT "sourceTaskId" FROM approval_requests WHERE id = ${replyCard.askId}`,
      )?.sourceTaskId;
      let followUpId: string | undefined;
      expect(
        await pollUntil(() => {
          followUpId = ctx.db.get<{ id: string }>(
            sql`SELECT id FROM agent_tasks
                WHERE "taskType" = 'hitl-follow-up' AND "parentTaskId" = ${sourceTaskId}`,
          )?.id;
          return followUpId !== undefined;
        }, 15_000),
        "the answered request creates a hitl-follow-up task",
      );
      const followUpReply = `Got your answer: yes ${ctx.nonce}`;
      const status = async (taskId: string | undefined) =>
        asRecord((await ctx.api("GET", `/api/tasks/${taskId}`)).json).status;
      const finish = async (taskId: string | undefined, output: string) =>
        expectStatus(
          await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
            agentId: askerId,
            body: { status: "completed", output },
          }),
          [200],
          `finish ${taskId}`,
        );
      // The worker claims its ask first, ends it, then claims the follow-up.
      expect(
        await pollUntil(async () => {
          await ctx.api("GET", "/api/poll", { agentId: askerId });
          if ((await status(sourceTaskId)) === "in_progress") {
            await finish(sourceTaskId, `Asked ${ctx.nonce}`);
          }
          return (await status(followUpId)) === "in_progress";
        }, 30_000),
        "the asking worker claims its hitl-follow-up task",
      );
      await finish(followUpId, followUpReply);
      expect(
        await pollUntil(
          () =>
            calls.some(
              (c) =>
                c.method === "sendRichMessage" &&
                String(c.body.chat_id) === chatId &&
                JSON.stringify(c.body).includes(followUpReply),
            ),
          30_000,
        ),
        `the hitl-follow-up reply reaches the chat: ${JSON.stringify(calls.slice(-4)).slice(0, 1500)}`,
      );

      // No known requester: no click answers it, and the dashboard still does.
      const orphanTitle = `Agent asks with no requester ${ctx.nonce}`;
      // A fresh lead with no current task, so the asking task inherits no requester.
      const orphanLeadId = await registerAgent(ctx, "tg-appr-orphan", { lead: true });
      const orphanCard = await askOnTelegram(orphanTitle, { agentId: orphanLeadId });
      for (const clicker of [approverTelegramId, requesterTelegramId]) {
        await press(clicker, orphanCard, orphanTitle);
        expect(
          await refusedTo(clicker, /no known requester/),
          `${clicker} is refused on a request with no requester`,
        );
      }
      expect(
        (await getApproval(ctx, orphanCard.askId)).status === "pending",
        "a request with no requester stays pending after linked clicks",
      );
      await respondApproval(ctx, orphanCard.askId, { ok: { approved: true } });
      expect(
        (await getApproval(ctx, orphanCard.askId)).status === "approved",
        "the dashboard still answers a request with no requester",
      );

      expect(
        !calls.some((c) => JSON.stringify(c.body).includes(offChatTitle)),
        "a request from a task outside Telegram posts nothing",
      );
    } finally {
      try {
        if (configId) {
          await deleteConfig(ctx, configId);
          await reloadConfig(ctx);
        }
      } finally {
        mock.stop(true);
      }
    }
  },
};
