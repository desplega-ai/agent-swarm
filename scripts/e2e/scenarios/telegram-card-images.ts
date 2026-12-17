import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  callTool,
  deleteConfig,
  expectToolOk,
  putConfig,
  registerAgent,
  reloadConfig,
} from "./platform-helpers";

type Call = { method: string; text: string; photos: Uint8Array[] };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Charts and Tables of a Telegram card go out as PNG photos: the card text
 * keeps the rest and loses the table rows, and one media group carries a photo
 * per element. When Telegram refuses the photos, the elements still arrive, as
 * a text card.
 */
export const telegramCardImages: Scenario = {
  name: "telegram-card-images",
  // After platform-chat-sdk (651), which stops its own mock on the same port.
  order: 651.8,
  async run(ctx) {
    const leadId = await registerAgent(ctx, "tg-card-lead", { lead: true });
    const lead = await ctx.connectMcp(leadId);
    const channelId = `-${Number.parseInt(ctx.nonce.slice(0, 8), 16)}`;
    const threadId = `telegram:${channelId}`;
    const origin = asString(
      asRecord(JSON.parse(ctx.sutEnv.CHAT_SDK_API_URL_OVERRIDES ?? "{}")).telegram,
      "Telegram mock origin",
    );
    const calls: Call[] = [];
    let refusePhotos = false;
    let messageId = 7000;
    const bot = { id: 4244, is_bot: true, first_name: "Swarm", username: "swarm_e2e_bot" };
    const message = (text: string) => ({
      message_id: ++messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: Number(channelId), type: "group" },
      from: bot,
      text,
    });
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(origin).port),
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const call: Call = { method, text: "", photos: [] };
        if (request.headers.get("content-type")?.includes("multipart/form-data")) {
          for (const [, value] of await request.formData()) {
            if (typeof value === "string") call.text += value;
            else call.photos.push(new Uint8Array(await value.arrayBuffer()));
          }
        } else {
          call.text = JSON.stringify(await request.json().catch(() => ({})));
        }
        calls.push(call);
        if (method === "getMe") return Response.json({ ok: true, result: bot });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
        if (method === "sendMessage" || method === "sendRichMessage") {
          return Response.json({ ok: true, result: message(call.text) });
        }
        if (method === "sendMediaGroup" || method === "sendPhoto") {
          if (refusePhotos) {
            return Response.json(
              { ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" },
              { status: 400 },
            );
          }
          const sent = message("");
          return Response.json({ ok: true, result: method === "sendPhoto" ? sent : [sent] });
        }
        return Response.json({ ok: true, result: true });
      },
    });

    const card = (title: string, cell: string) => ({
      root: "card",
      elements: {
        card: { type: "Card", props: { title }, children: ["note", "chart", "table"] },
        note: { type: "Text", props: { content: "Weekly numbers" }, children: [] },
        chart: {
          type: "Chart",
          props: {
            title: "Deploys per day",
            chart: {
              type: "bar",
              categories: ["Mon", "Tue", "Wed"],
              series: [{ name: "Deploys", values: [180, 210, 195] }],
            },
          },
          children: [],
        },
        table: {
          type: "Table",
          props: {
            headers: ["Project", "Deploys"],
            rows: [
              [cell, "412"],
              ["api", "203"],
            ],
            align: ["left", "right"],
          },
          children: [],
        },
      },
    });

    let configId: string | undefined;
    try {
      configId = asString(
        (
          await putConfig(ctx, {
            key: "CHAT_SDK_ADAPTERS",
            value: JSON.stringify({
              telegram: {
                botToken: `telegram-bot-${crypto.randomUUID()}`,
                secretToken: `telegram-webhook-${crypto.randomUUID()}`,
                mode: "webhook",
              },
            }),
          })
        ).id,
        "adapter config id",
      );
      await reloadConfig(ctx);
      const status = await ctx.api("GET", "/api/integrations/chat/status");
      expectStatus(status, [200], "adapter status");
      expect(
        asRecords(status.json, "adapters").find((adapter) => adapter.name === "telegram")
          ?.health === "ok",
        "Telegram starts against the loopback mock",
      );

      const title = `Card photos ${ctx.nonce}`;
      const cell = `web-${ctx.nonce.slice(0, 6)}`;
      const start = calls.length;
      expectToolOk(
        await callTool(lead, "chat-post", {
          adapter: "telegram",
          threadId,
          card: card(title, cell),
        }),
        "chat-post a card with a chart and a table",
      );
      const sent = calls.slice(start);
      const text = sent.find(
        (c) => /^send(Rich)?Message$/.test(c.method) && c.text.includes(title),
      );
      expect(text, `the card text goes out: ${JSON.stringify(sent).slice(0, 1500)}`);
      expect(
        text.text.includes("Weekly numbers") && !text.text.includes(cell),
        `the card keeps its Text and drops the rendered table: ${text.text.slice(0, 1500)}`,
      );
      const group = sent.find((c) => c.method === "sendMediaGroup");
      expect(group, `the chart and table go as one media group: ${sent.map((c) => c.method)}`);
      expect(
        group.photos.length === 2 &&
          group.photos.every((png) => PNG_SIGNATURE.every((byte, i) => png[i] === byte)),
        `the media group carries two PNG photos: ${group.photos.map((p) => p.slice(0, 8))}`,
      );

      refusePhotos = true;
      const refusedTitle = `Card photos refused ${ctx.nonce}`;
      const refusedStart = calls.length;
      expectToolOk(
        await callTool(lead, "chat-post", {
          adapter: "telegram",
          threadId,
          card: card(refusedTitle, cell),
        }),
        "chat-post a card whose photos Telegram refuses",
      );
      const refused = calls.slice(refusedStart);
      expect(
        refused.some((c) => c.method === "sendMediaGroup"),
        `the photos were tried first: ${refused.map((c) => c.method)}`,
      );
      expect(
        refused.some(
          (c) =>
            /^send(Rich)?Message$/.test(c.method) &&
            c.text.includes(cell) &&
            c.text.includes("Deploys per day"),
        ),
        `refused photos arrive as text: ${JSON.stringify(refused).slice(0, 1500)}`,
      );
    } finally {
      try {
        if (configId) {
          await deleteConfig(ctx, configId);
          await reloadConfig(ctx);
        }
      } finally {
        await Promise.all([
          lead.close(),
          ctx.api("POST", "/close", { agentId: leadId, body: {} }),
          mock.stop(true),
        ]);
      }
    }
  },
};
