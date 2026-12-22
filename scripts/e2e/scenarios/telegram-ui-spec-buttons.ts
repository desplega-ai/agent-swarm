import { sql } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { cancelQuietly, claimTask, expectToolOk, registerWorker, withMcp } from "./core-helpers";
import { deleteConfig, putConfig, reloadConfig } from "./platform-helpers";
import { type CardScriptPin, pinCardScript, unpinCardScript } from "./task-ui-actions";

type Call = { method: string; body: Record<string, unknown>; messageId?: number };

const PROMPT = "Run the Telegram deploys report again.";
const leaf = (type: string, props: Record<string, unknown>) => ({ type, props, children: [] });
const rerunSpec = (title: string) => ({
  spec: {
    root: "c",
    elements: {
      c: { type: "Card", props: { title }, children: ["a"] },
      a: { type: "Actions", props: {}, children: ["b", "l"] },
      b: leaf("Button", { id: "rerun", label: "Run again" }),
      l: leaf("LinkButton", { label: "Open run", url: "https://example.com/run" }),
    },
  },
  actions: { rerun: { kind: "follow_up", prompt: PROMPT } },
});

const NEXT_PROMPT = "Send the refreshed Telegram deploys digest.";
/** Returns a fresh card whose only Button starts a follow-up. */
const REFRESH_SOURCE = `export default async function main(args: { label?: string }) {
  return {
    spec: {
      root: "c",
      elements: {
        c: { type: "Card", props: { title: \`Refreshed \${args.label ?? ""}\` }, children: ["a"] },
        a: { type: "Actions", props: {}, children: ["b"] },
        b: { type: "Button", props: { id: "next", label: "Send digest" }, children: [] },
      },
    },
    actions: { next: { kind: "follow_up", prompt: ${JSON.stringify(NEXT_PROMPT)} } },
  };
}
`;

/**
 * A task card `Button` on Telegram: the relayed card carries a short callback
 * token (Telegram's 64-byte limit), a stranger's click is refused in their DM
 * and starts nothing, the requester's click starts one follow-up that answers
 * in the same chat, and a second click starts none. A pinned script Button
 * edits the clicked message in place, and the refreshed card's own Button
 * starts a follow-up. With `UI_SPEC_ACTIONS_ENABLED` off the card keeps only
 * its LinkButton.
 */
export const telegramUiSpecButtons: Scenario = {
  name: "telegram-ui-spec-buttons",
  // After telegram-approval-buttons (651.5), which stops its own mock on the same port.
  order: 651.6,
  async run(ctx) {
    const chatId = `-${Number.parseInt(ctx.nonce.slice(0, 8), 16) + 1}`;
    const requesterTelegramId = String(7_100_000 + Number.parseInt(ctx.nonce.slice(0, 4), 16));
    const strangerTelegramId = String(Number(requesterTelegramId) + 1);
    const secretToken = `telegram-webhook-${crypto.randomUUID()}`;
    const origin = asString(
      asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}")).telegram,
      "Telegram mock origin",
    );
    const calls: Call[] = [];
    let nextMessageId = 6000;
    const bot = { id: 4244, is_bot: true, first_name: "Swarm", username: "swarm_e2e_bot" };
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(origin).port),
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const body = asRecord(await request.json().catch(() => ({})));
        if (method === "getMe") return Response.json({ ok: true, result: bot });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
        if (/^send(Rich)?Message$|^editMessageText$/.test(method)) {
          const messageId =
            method === "editMessageText" ? Number(body.message_id) : ++nextMessageId;
          calls.push({ method, body, messageId });
          return Response.json({
            ok: true,
            result: {
              message_id: messageId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: body.chat_id, type: "group" },
              from: bot,
              text: body.text ?? "",
            },
          });
        }
        calls.push({ method, body });
        return Response.json({ ok: true, result: true });
      },
    });

    const configIds: string[] = [];
    let adapterConfigId: string | undefined;
    const taskIds: string[] = [];
    const pin: CardScriptPin = {};
    try {
      const created = await ctx.api("POST", "/api/users", {
        body: {
          name: `Telegram Requester ${ctx.nonce}`,
          email: `tg-ui-spec-requester-${ctx.nonce}@example.com`,
          identities: [{ kind: "telegram", externalId: requesterTelegramId }],
        },
      });
      expectStatus(created, [200, 201], "create the linked requester");
      const requester = asString(asRecord(asRecord(created.json).user).id, "requester id");

      const botToken = `telegram-bot-${crypto.randomUUID()}`;
      const startAdapter = async (): Promise<string> => {
        const adapters = await putConfig(ctx, {
          key: "CHAT_SDK_ADAPTERS",
          value: JSON.stringify({ telegram: { botToken, secretToken, mode: "webhook" } }),
        });
        await reloadConfig(ctx);
        return asString(adapters.id, "adapter config id");
      };
      adapterConfigId = await startAdapter();

      const worker = await registerWorker(ctx, "tg-ui");
      /** Complete a chat task with the card. */
      const completeWithCard = async (
        title: string,
        uiSpec: Record<string, unknown> = rerunSpec(title),
      ): Promise<void> => {
        const created = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `telegram card ${title}`,
            agentId: worker,
            routingReason: "human_pinned",
            source: "chat",
            contextKey: `task:chat-sdk:telegram:${chatId}`,
            requestedByUserId: requester,
          },
        });
        expectStatus(created, [201], `create the chat task ${title}`);
        const taskId = asString(asRecord(created.json).id, "task id");
        taskIds.push(taskId);
        await claimTask(ctx, worker, taskId);
        await withMcp(ctx, worker, (conn) =>
          expectToolOk(conn, "store-progress", {
            taskId,
            status: "completed",
            output: "Deploys are ready.",
            uiSpec,
          }),
        );
      };
      /** The card's Telegram send. */
      const relayedCard = async (title: string): Promise<Call> => {
        let card: Call | undefined;
        const posted = await pollUntil(() => {
          card = calls.find((c) => JSON.stringify(c.body).includes(title) && c.body.reply_markup);
          return card !== undefined;
        }, 20_000);
        expect(
          posted && card,
          `no Telegram card for ${title}: ${JSON.stringify(calls).slice(0, 1500)}`,
        );
        return card;
      };

      const title = `Telegram card ${ctx.nonce}`;
      await completeWithCard(title);
      const card = await relayedCard(title);
      const keyboard = JSON.stringify(card.body.reply_markup);
      const rows = asRecord(card.body.reply_markup).inline_keyboard as Record<string, unknown>[][];
      const data = asString(
        rows.flat().find((button) => typeof button.callback_data === "string")?.callback_data,
        `callback button on the card: ${keyboard}`,
      );
      expect(
        data.includes('"a":"ua:') && Buffer.byteLength(data) <= 64 && !data.includes("rerun"),
        `the button carries a short lookup token: ${data}`,
      );
      expect(keyboard.includes("https://example.com/run"), `the LinkButton stays: ${keyboard}`);
      const parent = taskIds[0] as string;

      let updateId = Number.parseInt(ctx.nonce.slice(0, 6), 16) + 100;
      const click = async (fromId: string, target = { data, messageId: card.messageId }) => {
        const response = await ctx.api("POST", "/api/integrations/chat/telegram/webhook", {
          headers: { "X-Telegram-Bot-Api-Secret-Token": secretToken },
          body: {
            update_id: ++updateId,
            callback_query: {
              id: `cq-${updateId}`,
              from: { id: Number(fromId), is_bot: false, first_name: "Clicker" },
              chat_instance: "e2e",
              message: {
                message_id: target.messageId,
                date: Math.floor(Date.now() / 1000),
                chat: { id: Number(chatId), type: "group" },
                text: title,
              },
              data: target.data,
            },
          },
        });
        expectStatus(response, [200], `Telegram callback from ${fromId}`);
      };
      const dmTo = (userId: string, text: RegExp) =>
        pollUntil(
          () =>
            calls.some(
              (c) => String(c.body.chat_id) === userId && text.test(JSON.stringify(c.body)),
            ),
          15_000,
        );
      const followUps = (parentId = parent, prompt = PROMPT) =>
        ctx.db.query<{ id: string; source: string; contextKey: string; requestedByUserId: string }>(
          sql`SELECT id, source, "contextKey", "requestedByUserId" FROM agent_tasks WHERE "parentTaskId" = ${parentId} AND task LIKE ${`%${prompt}%`}`,
        );

      await click(strangerTelegramId);
      expect(
        await dmTo(strangerTelegramId, /Only the person who asked/),
        `the stranger is refused in a DM: ${JSON.stringify(calls).slice(-1500)}`,
      );
      expect(followUps().length === 0, "a stranger's click starts nothing");

      await click(requesterTelegramId);
      expect(
        await pollUntil(() => followUps().length === 1, 15_000),
        "the click starts a follow-up",
      );
      const followUp = followUps()[0];
      expect(
        followUp?.source === "chat" &&
          followUp.contextKey === `task:chat-sdk:telegram:${chatId}` &&
          followUp.requestedByUserId === requester,
        `the follow-up answers in the chat for the requester: ${JSON.stringify(followUp)}`,
      );
      if (followUp) taskIds.push(followUp.id);

      await click(requesterTelegramId);
      expect(await dmTo(requesterTelegramId, /already ran/), "a second click is refused");
      expect(followUps().length === 1, "a second click starts no second follow-up");

      // A pinned script Button: the click edits the clicked message with the script's card.
      const scriptName = await pinCardScript(ctx, "tg-ui-script", REFRESH_SOURCE, pin);
      const scriptTitle = `Telegram script card ${ctx.nonce}`;
      await completeWithCard(scriptTitle, {
        spec: {
          root: "c",
          elements: {
            c: { type: "Card", props: { title: scriptTitle }, children: ["a"] },
            a: { type: "Actions", props: {}, children: ["b"] },
            b: leaf("Button", { id: "refresh", label: "Refresh" }),
          },
        },
        actions: { refresh: { kind: "script", script: scriptName, args: { label: ctx.nonce } } },
      });
      const scriptTask = taskIds.at(-1) as string;
      const scriptCard = await relayedCard(scriptTitle);
      const callbackOf = (markup: unknown): string | undefined =>
        ((asRecord(markup).inline_keyboard ?? []) as Record<string, unknown>[][])
          .flat()
          .map((button) => button.callback_data)
          .find((value): value is string => typeof value === "string");
      const refreshData = asString(callbackOf(scriptCard.body.reply_markup), "refresh button");
      await click(requesterTelegramId, { data: refreshData, messageId: scriptCard.messageId });
      const refreshedTitle = `Refreshed ${ctx.nonce}`;
      let edit: Call | undefined;
      const edited = await pollUntil(() => {
        edit = calls.find(
          (c) => c.method === "editMessageText" && JSON.stringify(c.body).includes(refreshedTitle),
        );
        return edit !== undefined;
      }, 20_000);
      expect(
        edited && edit,
        `the click did not edit the card: ${JSON.stringify(calls).slice(-1500)}`,
      );
      expect(
        String(edit.body.chat_id) === chatId &&
          Number(edit.body.message_id) === scriptCard.messageId,
        `the edit targets the clicked message ${chatId}/${scriptCard.messageId}: ${JSON.stringify(edit.body)}`,
      );
      const nextData = asString(callbackOf(edit.body.reply_markup), "refreshed card button");
      expect(
        nextData.includes('"a":"ua:') &&
          Buffer.byteLength(nextData) <= 64 &&
          nextData !== refreshData,
        `the refreshed card carries its own lookup token: ${nextData}`,
      );

      // The refreshed card's Button is live: it starts its follow-up in the chat.
      await click(requesterTelegramId, { data: nextData, messageId: scriptCard.messageId });
      expect(
        await pollUntil(() => followUps(scriptTask, NEXT_PROMPT).length === 1, 15_000),
        "the refreshed card's button starts its follow-up",
      );
      const next = followUps(scriptTask, NEXT_PROMPT)[0];
      expect(
        next?.source === "chat" &&
          next.contextKey === `task:chat-sdk:telegram:${chatId}` &&
          next.requestedByUserId === requester,
        `the refreshed button's follow-up answers in the chat: ${JSON.stringify(next)}`,
      );
      expect(
        !calls.some(
          (c) =>
            String(c.body.chat_id) === requesterTelegramId &&
            /refreshed in the dashboard/.test(JSON.stringify(c.body)),
        ),
        "an edited card sends no dashboard fallback DM",
      );

      // Stored with actions on, relayed with them off: hold the relay by stopping the adapter.
      await deleteConfig(ctx, adapterConfigId);
      adapterConfigId = undefined;
      await reloadConfig(ctx);
      const offTitle = `Telegram card off ${ctx.nonce}`;
      await completeWithCard(offTitle);
      const off = await putConfig(ctx, { key: "UI_SPEC_ACTIONS_ENABLED", value: "false" });
      configIds.push(asString(off.id, "flag config id"));
      adapterConfigId = await startAdapter();
      const offKeyboard = JSON.stringify((await relayedCard(offTitle)).body.reply_markup);
      expect(
        !offKeyboard.includes("callback_data") && offKeyboard.includes("https://example.com/run"),
        `with actions off only the LinkButton stays: ${offKeyboard}`,
      );
    } finally {
      try {
        for (const taskId of taskIds) {
          const children = ctx.db.query<{ id: string }>(
            sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${taskId}`,
          );
          for (const child of children) await cancelQuietly(ctx, child.id);
        }
        await unpinCardScript(ctx, pin);
        if (adapterConfigId) configIds.push(adapterConfigId);
        for (const id of configIds) await deleteConfig(ctx, id);
        await reloadConfig(ctx);
      } finally {
        mock.stop(true);
      }
    }
  },
};
