import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { cancelQuietly, claimTask } from "./core-helpers";
import { deleteConfig, putConfig, registerAgent, reloadConfig } from "./platform-helpers";

type Call = { method: string; body: Record<string, unknown> };

const sentText = (body: Record<string, unknown>) =>
  String(body.text ?? asRecord(body.rich_message).markdown ?? "");

/**
 * Telegram answer settings and reaction overrides, driven by a real inbound DM
 * topic message: the config API refuses a reaction outside the Bot API list,
 * `CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED=false` drops the `#<id>` line,
 * `CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED=false` posts the answer in the DM
 * topic without quoting the ask, `CHAT_SDK_TELEGRAM_FOLD_CHARS=0` never folds,
 * and the `CHAT_SDK_TELEGRAM_REACTION_*` keys pick the emoji. With the keys
 * removed, the next answer quotes the ask and carries the tag again.
 */
export const telegramAnswerSettings: Scenario = {
  name: "telegram-answer-settings",
  // After telegram-ui-spec-buttons (651.6), which stops its own mock on the same port.
  order: 651.7,
  async run(ctx) {
    const userId = 7_300_000 + Number.parseInt(ctx.nonce.slice(0, 4), 16);
    const topicId = 7;
    const secretToken = `telegram-webhook-${crypto.randomUUID()}`;
    const origin = asString(
      asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}")).telegram,
      "Telegram mock origin",
    );
    const calls: Call[] = [];
    let nextMessageId = 7000;
    const bot = { id: 4245, is_bot: true, first_name: "Swarm", username: "swarm_e2e_bot" };
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(origin).port),
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const body = asRecord(await request.json().catch(() => ({})));
        calls.push({ method, body });
        if (method === "getMe") return Response.json({ ok: true, result: bot });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
        if (/^send(Rich)?Message$/.test(method)) {
          return Response.json({
            ok: true,
            result: {
              message_id: ++nextMessageId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: body.chat_id, type: "private" },
              from: bot,
              text: sentText(body),
            },
          });
        }
        return Response.json({ ok: true, result: true });
      },
    });

    const configIds = new Map<string, string>();
    const taskIds: string[] = [];
    const setKey = async (key: string, value: string) => {
      const row = await putConfig(ctx, { key, value });
      configIds.set(key, asString(row.id, `${key} config id`));
    };
    let updateId = Number.parseInt(ctx.nonce.slice(0, 6), 16) + 500;
    let askId = 300;
    try {
      // ── the config API keeps a reaction on the Bot API list ───────────────
      for (const [key, value] of [
        ["CHAT_SDK_TELEGRAM_REACTION_COMPLETED", "✅"],
        ["CHAT_SDK_TELEGRAM_REACTION_ACCEPTED", "eyes"],
        ["CHAT_SDK_TELEGRAM_FOLD_CHARS", "-1"],
        ["CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED", "maybe"],
      ] as const) {
        const refused = await ctx.api("PUT", "/api/config", {
          body: { scope: "global", key, value },
        });
        expectStatus(refused, [400], `PUT ${key}=${value} is refused`);
        expect(refused.text.includes(key), `the refusal names ${key}: ${refused.text}`);
      }

      await setKey(
        "CHAT_SDK_ADAPTERS",
        JSON.stringify({
          telegram: {
            botToken: `telegram-bot-${crypto.randomUUID()}`,
            secretToken,
            mode: "webhook",
          },
        }),
      );
      await setKey("CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED", "false");
      await setKey("CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED", "false");
      await setKey("CHAT_SDK_TELEGRAM_FOLD_CHARS", "0");
      // `!now` skips the buffer, so the ask gets the `now` reaction.
      await setKey("CHAT_SDK_TELEGRAM_REACTION_NOW", "🤔");
      // A keyboard heart carries U+FE0F; the bot sends the listed `❤`.
      await setKey("CHAT_SDK_TELEGRAM_REACTION_COMPLETED", "\u2764\uFE0F");
      await reloadConfig(ctx);

      const worker = await registerAgent(ctx, "tg-settings");

      /**
       * Send `text` to the bot and return the task it creates: in the DM topic,
       * or with `groupId` in a supergroup without topics.
       */
      const ask = async (
        text: string,
        groupId?: number,
      ): Promise<{ taskId: string; messageId: number }> => {
        const messageId = ++askId;
        const chatId = groupId ?? userId;
        const response = await ctx.api("POST", "/api/integrations/chat/telegram/webhook", {
          headers: { "X-Telegram-Bot-Api-Secret-Token": secretToken },
          body: {
            update_id: ++updateId,
            message: {
              message_id: messageId,
              ...(groupId === undefined
                ? { message_thread_id: topicId, is_topic_message: true }
                : {}),
              date: Math.floor(Date.now() / 1000),
              chat:
                groupId === undefined
                  ? { id: userId, type: "private", first_name: "Asker" }
                  : { id: groupId, type: "supergroup", title: "Settings group" },
              from: { id: userId, is_bot: false, first_name: "Asker" },
              // A group message reaches the bot only when it mentions the bot.
              ...(groupId === undefined
                ? { text: `!now swarm#${worker} ${text}` }
                : {
                    text: `@${bot.username} !now swarm#${worker} ${text}`,
                    entities: [{ type: "mention", offset: 0, length: bot.username.length + 1 }],
                  }),
            },
          },
        });
        expectStatus(response, [200], `Telegram message ${messageId}`);
        const mention = `${chatId}:${messageId}`;
        let taskId: string | undefined;
        expect(
          await pollUntil(() => {
            taskId = ctx.db.get<{ id: string }>(
              sql`SELECT id FROM agent_tasks WHERE "mentionMessageId" = ${mention}`,
            )?.id;
            return taskId !== undefined;
          }, 15_000),
          `the message ${messageId} creates a task`,
        );
        taskIds.push(taskId as string);
        return { taskId: taskId as string, messageId };
      };

      /** Finish the task as the worker and return its relayed Telegram send. */
      const answer = async (
        taskId: string,
        output: string,
        status: "completed" | "failed" = "completed",
      ): Promise<Call> => {
        await claimTask(ctx, worker, taskId);
        expectStatus(
          await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
            agentId: worker,
            body: status === "completed" ? { status, output } : { status, failureReason: output },
          }),
          [200],
          `finish ${taskId}`,
        );
        let sent: Call | undefined;
        expect(
          await pollUntil(() => {
            sent = calls.find(
              (call) =>
                /^send(Rich)?Message$/.test(call.method) &&
                sentText(call.body).includes(output.split("\n")[0] ?? output),
            );
            return sent !== undefined;
          }, 20_000),
          `the answer of ${taskId} posts: ${JSON.stringify(calls.slice(-4)).slice(-1500)}`,
        );
        return sent as Call;
      };

      const reactionsOn = (messageId: number) =>
        calls
          .filter(
            (call) => call.method === "setMessageReaction" && call.body.message_id === messageId,
          )
          .map((call) => JSON.stringify(call.body.reaction));

      // ── settings on ────────────────────────────────────────────────────────
      const first = await ask(`settings on ${ctx.nonce}`);
      expect(
        await pollUntil(
          () => reactionsOn(first.messageId).includes('[{"type":"emoji","emoji":"🤔"}]'),
          10_000,
        ),
        `the ask gets the configured now reaction: ${reactionsOn(first.messageId)}`,
      );
      const longOutput = `Plain answer ${ctx.nonce}.\n\n${"word ".repeat(400).trim()}`;
      const plain = await answer(first.taskId, longOutput);
      const plainText = sentText(plain.body);
      expect(
        plainText.startsWith(`Plain answer ${ctx.nonce}.`) &&
          !plainText.includes(first.taskId.slice(0, 8)),
        `the answer has no task tag: ${plainText.slice(0, 200)}`,
      );
      expect(!plainText.includes("<details>"), "fold threshold 0 never folds");
      expect(
        plain.body.reply_parameters === undefined,
        `no quote in the DM topic: ${JSON.stringify(plain.body)}`,
      );
      expect(plain.body.message_thread_id === topicId, `the answer stays in topic ${topicId}`);
      expect(
        await pollUntil(
          () => reactionsOn(first.messageId).includes('[{"type":"emoji","emoji":"❤"}]'),
          10_000,
        ),
        `the completed reaction is the configured heart: ${reactionsOn(first.messageId)}`,
      );

      // ── a group keeps the quote; a failed task keeps its status line ──────
      await setKey("CHAT_SDK_TELEGRAM_FOLD_CHARS", "20");
      await setKey("CHAT_SDK_TELEGRAM_REACTION_FAILED", "");
      await reloadConfig(ctx);
      const groupId = -(1_000_000 + Number.parseInt(ctx.nonce.slice(0, 6), 16));
      const group = await ask(`group ${ctx.nonce}`, groupId);
      const failure = `Group failure ${ctx.nonce}.\n\nThis reason is longer than twenty characters.`;
      const failed = await answer(group.taskId, failure, "failed");
      const failedText = sentText(failed.body);
      expect(
        failedText.startsWith("**Task failed.**") && !failedText.includes(group.taskId.slice(0, 8)),
        `an untagged failed answer starts with its status line: ${failedText.slice(0, 200)}`,
      );
      expect(
        failedText.includes("<details><summary>Rest of the answer</summary>"),
        `fold threshold 20 folds the reason: ${failedText.slice(0, 300)}`,
      );
      expect(
        asRecord(failed.body.reply_parameters).message_id === group.messageId,
        `a group answer still quotes the ask: ${JSON.stringify(failed.body).slice(0, 300)}`,
      );
      expect(
        await pollUntil(() => reactionsOn(group.messageId).at(-1) === "[]", 10_000),
        `a disabled failed reaction clears the bot's reaction: ${reactionsOn(group.messageId)}`,
      );

      // ── keys removed: the next answer quotes the ask and carries the tag ───
      for (const key of [
        "CHAT_SDK_TELEGRAM_TASK_TAG_ENABLED",
        "CHAT_SDK_TELEGRAM_DM_THREAD_REPLY_ENABLED",
      ]) {
        await deleteConfig(ctx, configIds.get(key) as string);
        configIds.delete(key);
      }
      await reloadConfig(ctx);
      const second = await ask(`settings off ${ctx.nonce}`);
      const quoted = await answer(second.taskId, `Quoted answer ${ctx.nonce}.`);
      expect(
        sentText(quoted.body).includes(second.taskId.slice(0, 8)),
        `the default answer carries the task tag: ${sentText(quoted.body).slice(0, 200)}`,
      );
      expect(
        asRecord(quoted.body.reply_parameters).message_id === second.messageId,
        `the default answer quotes the ask: ${JSON.stringify(quoted.body)}`,
      );
    } finally {
      try {
        for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
        for (const id of configIds.values()) await deleteConfig(ctx, id);
        await reloadConfig(ctx);
      } finally {
        mock.stop(true);
      }
    }
  },
};
