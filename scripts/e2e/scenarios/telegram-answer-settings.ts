import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { callTool, cancelQuietly, claimTask, expectToolOk, withMcp } from "./core-helpers";
import { deleteConfig, putConfig, registerAgent, reloadConfig } from "./platform-helpers";

type Call = { method: string; body: Record<string, unknown> };

const sentText = (body: Record<string, unknown>) =>
  String(body.text ?? asRecord(body.rich_message).markdown ?? "");

/**
 * Telegram answer settings and reaction overrides, driven by real inbound DM
 * topic messages: the config API refuses a reaction outside the Bot API list,
 * an explicitly empty reaction key counts as set, `..._TASK_TAG_ENABLED=false`
 * drops the `#<id>` line, `..._DM_THREAD_REPLY_ENABLED=false` posts both the
 * final answer and a `chat-reply` in the DM topic without quoting the ask,
 * `..._FOLD_CHARS=0` never folds, and the `..._REACTION_*` keys pick the emoji.
 * With every override removed, the defaults apply again: the tag, the quote,
 * folding above 1000 characters and the default reactions. Last, distinct
 * `STEERED`, `ACCEPTED` and `BUFFERED` emoji show a steering message and the
 * first and later messages of one batch each read their own key. A cited
 * answer and `chat-reply` turn `[citation:N]` markers into links and drop a
 * marker with no entry, before the answer folds; a live draft drops them. A
 * marker-only `chat-reply` posts just its card, and errors with no card. A task list
 * in an ask reaches the task with its checkboxes.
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
    /** Agents this run registers; closed at the end so later scenarios never route to them. */
    const agents: string[] = [];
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
      // An explicitly empty reaction is a setting (off), not an absent key.
      await setKey("CHAT_SDK_TELEGRAM_REACTION_FAILED", "");
      await reloadConfig(ctx);
      const presence = await ctx.api(
        "GET",
        "/api/config/env-presence?keys=CHAT_SDK_TELEGRAM_REACTION_FAILED,CHAT_SDK_TELEGRAM_REACTION_BUFFERED",
      );
      expectStatus(presence, [200], "env presence of the reaction keys");
      const present = asRecord(asRecord(presence.json).presence);
      expect(
        present.CHAT_SDK_TELEGRAM_REACTION_FAILED === true &&
          present.CHAT_SDK_TELEGRAM_REACTION_BUFFERED === false,
        `an empty FAILED is present, an unset BUFFERED is not: ${JSON.stringify(present)}`,
      );

      const worker = await registerAgent(ctx, "tg-settings");
      agents.push(worker);

      /** Post `text` to the bot, in the DM topic or with `groupId` in a supergroup without topics. */
      const post = async (text: string, groupId?: number): Promise<number> => {
        const messageId = ++askId;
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
                ? { text }
                : {
                    text: `@${bot.username} ${text}`,
                    entities: [{ type: "mention", offset: 0, length: bot.username.length + 1 }],
                  }),
            },
          },
        });
        expectStatus(response, [200], `Telegram message ${messageId}`);
        return messageId;
      };

      /** Wait for the task that answers message `messageId` of `chatId`. */
      const taskFor = async (chatId: number, messageId: number): Promise<string> => {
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
        return taskId as string;
      };

      /** Send a `!now` ask routed to `agentId` (the worker by default) and return its task. */
      const ask = async (
        text: string,
        groupId?: number,
        agentId = worker,
      ): Promise<{ taskId: string; messageId: number }> => {
        const messageId = await post(`!now swarm#${agentId} ${text}`, groupId);
        return { taskId: await taskFor(groupId ?? userId, messageId), messageId };
      };

      /** Finish the task as the worker and return its relayed Telegram send. */
      const answer = async (
        taskId: string,
        output: string,
        status: "completed" | "failed" = "completed",
        claim = true,
      ): Promise<Call> => {
        if (claim) await claimTask(ctx, worker, taskId);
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
      // A progress chat-reply follows the same DM-topic anchor rule as the answer.
      await claimTask(ctx, worker, first.taskId);
      const progress = `Progress ${ctx.nonce}`;
      await withMcp(ctx, worker, (conn) => expectToolOk(conn, "chat-reply", { text: progress }));
      const reply = calls.find(
        (call) =>
          /^send(Rich)?Message$/.test(call.method) && sentText(call.body).includes(progress),
      );
      expect(reply !== undefined, `chat-reply posts: ${JSON.stringify(calls.slice(-3))}`);
      expect(
        reply?.body.reply_parameters === undefined && reply?.body.message_thread_id === topicId,
        `chat-reply stays in topic ${topicId} without a quote: ${JSON.stringify(reply?.body)}`,
      );
      const longOutput = `Plain answer ${ctx.nonce}.\n\n${"word ".repeat(400).trim()}`;
      const plain = await answer(first.taskId, longOutput, "completed", false);
      const plainText = sentText(plain.body);
      expect(
        plainText === longOutput,
        `untagged and unfolded, the answer is the body alone: ${plainText.slice(0, 200)}`,
      );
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

      // ── every override removed: the defaults apply again ──────────────────
      for (const [key, id] of [...configIds]) {
        if (key === "CHAT_SDK_ADAPTERS") continue;
        await deleteConfig(ctx, id);
        configIds.delete(key);
      }
      await reloadConfig(ctx);
      const atAsk = await ask(`at the fold limit ${ctx.nonce}`);
      const atOutput = `At limit ${ctx.nonce} `.padEnd(1000, "x");
      const atLimit = await answer(atAsk.taskId, atOutput);
      const atText = sentText(atLimit.body);
      // The emitted answer is the escaped tag line, a blank line and the body.
      const atTag = `\\#${atAsk.taskId.slice(0, 8)} · platform-tg-settings-${ctx.nonce}`;
      expect(
        atText === `${atTag}\n\n${atOutput}`,
        `the default answer is the task tag and the body: ${atText.slice(0, 200)}`,
      );
      expect(!atText.includes("<details>"), "1000 characters do not fold by default");
      expect(
        asRecord(atLimit.body.reply_parameters).message_id === atAsk.messageId,
        `the default answer quotes the ask: ${JSON.stringify(atLimit.body).slice(0, 300)}`,
      );
      const overAsk = await ask(`over the fold limit ${ctx.nonce}`);
      const overOutput = `Over limit ${ctx.nonce} `.padEnd(1001, "y");
      const overText = sentText((await answer(overAsk.taskId, overOutput)).body);
      expect(
        overText.includes("<details><summary>Full answer</summary>"),
        `1001 characters fold by default: ${overText.slice(0, 200)}`,
      );
      for (const asked of [atAsk, overAsk]) {
        expect(
          await pollUntil(() => {
            const seen = reactionsOn(asked.messageId);
            return (
              seen[0] === '[{"type":"emoji","emoji":"⚡"}]' &&
              seen.at(-1) === '[{"type":"emoji","emoji":"👍"}]'
            );
          }, 10_000),
          `default now and completed reactions: ${reactionsOn(asked.messageId)}`,
        );
      }

      // ── a task list keeps its checkboxes ──────────────────────────────────
      const taskList = [
        "- [x] write docs",
        "- [ ] ship it",
        "- no box",
        "",
        "3. [x] tag",
        "   the release",
        "4. [ ] announce it",
      ].join("\n");
      const listed = await ask(`task list ${ctx.nonce}\n\n${taskList}`);
      const listedTask = ctx.db.get<{ task: string }>(
        sql`SELECT task FROM agent_tasks WHERE id = ${listed.taskId}`,
      )?.task;
      expect(
        listedTask?.includes(taskList) === true,
        `the task keeps the checkboxes of the message: ${JSON.stringify(listedTask)}`,
      );
      await cancelQuietly(ctx, listed.taskId);

      // ── citation markers render as links, before the fold ─────────────────
      // Drafts on: a progress line with a marker shows as a draft without it.
      await setKey("TELEGRAM_NATIVE_STREAMING_ENABLED", "true");
      await reloadConfig(ctx);
      const cited = await ask(`citations ${ctx.nonce}`);
      await claimTask(ctx, worker, cited.taskId);
      const citations = [
        { index: 1, kind: "url", ref: "https://openrouter.ai/deepseek", label: "OpenRouter" },
        // The suite runs with CITATION_VERIFIES_ENABLED=false; the ✓ case is a relay unit test.
        { index: 2, kind: "github", ref: "desplega-ai/agent-swarm#1", label: "PR" },
      ];
      const citedLead = `Cited ${ctx.nonce} via OpenRouter [citation:1]. PR [citation:2]. Gone [citation:3].`;
      const citedOutput = `${citedLead}\n\n${"z ".repeat(600).trim()}`;
      await withMcp(ctx, worker, async (conn) => {
        // Citation 1 is stored with the progress, so the chat-reply below can link it.
        await expectToolOk(conn, "store-progress", {
          taskId: cited.taskId,
          status: "in_progress",
          progress: `Drafting ${ctx.nonce} [citation:1] now.`,
          citations: [citations[0]],
        });
        let draft = "";
        expect(
          await pollUntil(() => {
            draft = String(
              calls.findLast(
                (call) =>
                  call.method === "sendMessageDraft" &&
                  String(call.body.text).includes(`Drafting ${ctx.nonce}`),
              )?.body.text ?? "",
            );
            return draft !== "";
          }, 10_000),
          `the progress shows as a draft: ${JSON.stringify(calls.slice(-3)).slice(-800)}`,
        );
        expect(
          draft.includes(`Drafting ${ctx.nonce} now.`) && !draft.includes("[citation:"),
          `the draft keeps the prose without the marker: ${draft}`,
        );
        await expectToolOk(conn, "chat-reply", {
          text: `Reply ${ctx.nonce} [citation:1] and [citation:3] done.`,
        });
        const reply = calls.findLast(
          (call) =>
            /^send(Rich)?Message$/.test(call.method) &&
            sentText(call.body).includes(`Reply ${ctx.nonce}`),
        );
        const replied = reply ? sentText(reply.body) : "";
        expect(
          replied.includes(`Reply ${ctx.nonce} [[1]](https://openrouter.ai/deepseek) and done.`) &&
            !replied.includes("[citation:"),
          `the chat-reply links citation 1 and drops marker 3: ${replied}`,
        );
        // Text that is only a dropped marker: the card still posts, once.
        const cardTitle = `Marker card ${ctx.nonce}`;
        const sends = () => calls.filter((call) => /^send(Rich)?Message$/.test(call.method));
        const before = sends().length;
        await expectToolOk(conn, "chat-reply", {
          text: "[citation:3]",
          card: {
            root: "card",
            elements: { card: { type: "Card", props: { title: cardTitle }, children: [] } },
          },
        });
        const markerSends = sends()
          .slice(before)
          .map((call) => sentText(call.body));
        expect(
          markerSends.length === 1 &&
            markerSends[0]?.includes(cardTitle) &&
            !markerSends[0]?.includes("[citation:"),
          `a marker-only reply posts exactly its card: ${JSON.stringify(markerSends)}`,
        );
        // The same reply with no card has nothing to send: an error and no post.
        const empty = await callTool(conn, "chat-reply", { text: "[citation:3]" });
        expect(empty.isError, `a marker-only reply with no card errors: ${empty.text}`);
        expect(
          sends().length === before + 1,
          `a marker-only reply with no card posts nothing: ${JSON.stringify(sends().slice(before + 1))}`,
        );
        const completion = {
          taskId: cited.taskId,
          status: "completed",
          output: citedOutput,
          citations,
        };
        // The missing entry 3 refuses the first completion once; the retry lands.
        const refused = await callTool(conn, "store-progress", completion);
        expect(refused.isError, `[citation:3] with no entry refuses once: ${refused.text}`);
        await expectToolOk(conn, "store-progress", completion);
      });
      let citedSends: string[] = [];
      expect(
        await pollUntil(() => {
          citedSends = calls
            .filter((call) => /^send(Rich)?Message$/.test(call.method))
            .map((call) => sentText(call.body))
            .filter((text) => text.includes(ctx.nonce) && /Cited|Reply/.test(text));
          return citedSends.some((text) => text.includes("Sources:"));
        }, 20_000),
        `the cited answer posts: ${JSON.stringify(citedSends).slice(-1500)}`,
      );
      const citedText = citedSends.join("\n");
      for (const fragment of [
        "OpenRouter [[1]](https://openrouter.ai/deepseek).",
        "PR [[2]](https://github.com/desplega-ai/agent-swarm/issues/1).",
        "Gone.",
        "<details><summary>Rest of the answer</summary>",
      ]) {
        expect(
          citedText.includes(fragment),
          `cited posts include ${fragment}: ${citedText.replace(/z( z)+/g, "z…").slice(0, 900)}`,
        );
      }
      expect(
        !citedText.includes("[citation:") && !citedText.includes("#verified-"),
        `no raw marker or fragment check reaches Telegram: ${citedText.slice(0, 600)}`,
      );
      for (const text of citedSends) {
        expect(
          text.split("<details>").length === text.split("</details>").length,
          `each message keeps its <details> block whole: ${text.slice(-300)}`,
        );
      }

      // ── steering and a batch each read their own reaction key ──────────────
      await setKey("CHAT_SDK_TELEGRAM_REACTION_STEERED", "🫡");
      await setKey("CHAT_SDK_TELEGRAM_REACTION_ACCEPTED", "🤔");
      await setKey("CHAT_SDK_TELEGRAM_REACTION_BUFFERED", "🔥");
      // Room for two posts in one batch.
      await setKey("CHAT_SDK_BUFFER_MS", "5000");
      await reloadConfig(ctx);
      const lead = await registerAgent(ctx, "tg-settings-lead", { lead: true });
      agents.push(lead);
      const running = await ask(`steer base ${ctx.nonce}`, undefined, lead);
      await claimTask(ctx, lead, running.taskId);
      const steerId = await post(`steer the running task ${ctx.nonce}`);
      expect(
        await pollUntil(
          () => reactionsOn(steerId).includes('[{"type":"emoji","emoji":"🫡"}]'),
          10_000,
        ),
        `a steering message gets the steered reaction: ${reactionsOn(steerId)}`,
      );
      expectStatus(
        await ctx.api("POST", `/api/tasks/${running.taskId}/finish`, {
          agentId: lead,
          body: { status: "completed", output: `Steered answer ${ctx.nonce}.` },
        }),
        [200],
        `finish ${running.taskId}`,
      );
      // The webhook answers before it handles the update, so the second post
      // waits for the first to reach the buffer (its reaction) to keep the order.
      const batchFirst = await post(`first of a batch ${ctx.nonce}`);
      expect(
        await pollUntil(() => reactionsOn(batchFirst).length > 0, 4_000),
        "the first message of a batch is acknowledged before the buffer flushes",
      );
      const batchSecond = await post(`second of a batch ${ctx.nonce}`);
      expect(
        await pollUntil(
          () =>
            reactionsOn(batchFirst)[0] === '[{"type":"emoji","emoji":"🤔"}]' &&
            reactionsOn(batchSecond)[0] === '[{"type":"emoji","emoji":"🔥"}]',
          10_000,
        ),
        `the first message is accepted, the next buffered: ${reactionsOn(batchFirst)} / ${reactionsOn(batchSecond)}`,
      );
      await taskFor(userId, batchSecond);
    } finally {
      try {
        const threadTasks = ctx.db.query<{ id: string }>(
          sql`SELECT id FROM agent_tasks WHERE "mentionMessageId" LIKE ${`${userId}:%`}`,
        );
        for (const { id } of threadTasks) if (!taskIds.includes(id)) taskIds.push(id);
        for (const taskId of taskIds) await cancelQuietly(ctx, taskId);
        for (const id of configIds.values()) await deleteConfig(ctx, id);
        await reloadConfig(ctx);
        for (const agentId of agents) await ctx.api("POST", "/close", { agentId, body: {} });
      } finally {
        mock.stop(true);
      }
    }
  },
};
