import { createHash } from "node:crypto";
import { editDbFixture, sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { startSlackMock, stopSlackMock } from "../slack";
import {
  adminToken,
  grantActiveVersion,
  installInline,
  legacyExtensionsFixture,
} from "./extension-helpers";
import {
  callTool,
  ensureLead,
  expectToolError,
  expectToolOk,
  registerAgent,
} from "./knowledge-helpers";
import { putConfig, reloadConfig } from "./platform-helpers";

/**
 * Chat and human input runtime operations (`slack-post`, `slack-start-thread`, `slack-update`,
 * `chat-post`, `request-human-input`, `cancel-approval-request`) for a principal-mode extension,
 * on an isolated API and database using the Slack mock and a local Telegram Chat SDK mock.
 *
 * Proves:
 * - Without grants, all six operations are refused (403 with /runtime-grants hint).
 * - Closed and denied chat tools are rejected by the grant API (400) and refused even with a
 *   forced DB row in `extension_permissions`.
 * - With grants:
 *   - `slack-start-thread` and `slack-post` post to Slack channels under `username: extension.name`
 *     with `slack_messages.created_by = extension:<id>@<version>`, and refuse Slack DMs (`U...`,
 *     `D...`) and reserved Swarm button `action_id` values.
 *   - `slack-update` edits only Slack messages posted by this extension (across version upgrades),
 *     refusing another extension's message, a Lead's message, and unknown timestamps.
 *   - `chat-post` posts text or cards to non-DM Chat SDK channels with `[Extension: <name>]`,
 *     skips its own `post.chat.message` hook, and refuses attachments, DMs (Telegram positive/biz,
 *     Slack `D`, Discord `@me`), and adapters whose target ID cannot prove a channel (Rocket.Chat).
 *   - `request-human-input` creates a detached approval request titled `[Extension: <name>] ...`
 *     with `createdByAgentId = extension:<id>@<version>` and refuses `type: "config"` questions.
 *   - `cancel-approval-request` cancels only the extension's own pending requests (recording
 *     `resolvedBy = extension:<id>@<version>`), refusing foreign, already-resolved, and unknown IDs
 *     with the same `forbidden` refusal.
 *   - An extension run credential cannot answer an approval request on behalf of a person; when an
 *     admin answers it, the extension receives `post.approval.resolved`.
 *   - Chat and human-input posting enforces a separate 60 calls per minute limit per installation
 *     (call 61 returns 429 while `send-task` in the same window still succeeds).
 *   - Legacy-mode extensions remain unchanged (continue posting without grants via their `ext:` agent).
 */

const CHAT_GRANTS = [
  "slack-post",
  "slack-start-thread",
  "slack-update",
  "chat-post",
  "request-human-input",
  "cancel-approval-request",
];

function chatHooks(mark: string, versionTag = "v1"): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

function summary(result: unknown) {
  const answer = (result ?? {}) as Answer;
  const data = answer.data ?? {};
  return {
    success: answer.success,
    status: answer.status,
    message: answer.message ?? data.message ?? data.error,
    code: data.code,
    channelId: data.channelId,
    ts: data.ts,
    messageTs: data.messageTs,
    messageId: data.messageId,
    threadId: data.threadId,
    requestId: data.requestId,
    url: data.url,
    alreadyCancelled: data.alreadyCancelled,
    approvalStatus: data.approvalRequest?.status,
  };
}

// ${versionTag}
const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const raw = args.key.slice(${mark.length + 1});
    const slash = raw.indexOf("/");
    const op = slash === -1 ? raw : raw.slice(0, slash);
    const encoded = slash === -1 ? "" : raw.slice(slash + 1).replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
    const payload = encoded ? JSON.parse(atob(padded)) : {};
    let result: unknown;
    try {
      if (op === "slack-post") {
        result = await ctx.swarm.slack_post(payload);
      } else if (op === "slack-start-thread") {
        result = await ctx.swarm.slack_startThread(payload);
      } else if (op === "slack-update") {
        result = await ctx.swarm.slack_update(payload);
      } else if (op === "chat-post") {
        result = await ctx.swarm.chat_post(payload);
      } else if (op === "request-human-input") {
        result = await ctx.swarm.request_humanInput(payload);
      } else if (op === "cancel-approval-request") {
        result = await ctx.swarm.approval_cancel(payload);
      } else if (op === "closed-slack-read") {
        result = await ctx.swarm.slack_read(payload);
      } else if (op === "heard-chat") {
        const value = await ctx.state.get("chat:" + String(payload.messageId));
        return block(JSON.stringify({ heard: value ?? null }));
      } else if (op === "heard-approval") {
        const value = await ctx.state.get("approval:" + String(payload.requestId));
        return block(JSON.stringify({ heard: value ?? null }));
      } else {
        return;
      }
    } catch (error) {
      return block(
        JSON.stringify({ threw: error instanceof Error ? error.message : String(error) }),
      );
    }
    return block(JSON.stringify(summary(result)));
  });

  api.on("post.chat.message", async (event, ctx) => {
    if (event.messageId) {
      await ctx.state.set("chat:" + event.messageId, event.direction);
    }
  });

  api.on("post.approval.resolved", async (event, ctx) => {
    await ctx.state.set("approval:" + event.requestId, event.status);
  });
};

export default extension;
`;
}

function rateHooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-burst/")) return;
    const encoded = args.key.slice(${mark.length + 7}).replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
    const payload = encoded ? JSON.parse(atob(padded)) : {};
    let okCount = 0;
    let earlyFailure: unknown = null;
    for (let batch = 0; batch < 6 && !earlyFailure; batch++) {
      const results = (await Promise.all(
        Array.from({ length: 10 }, (_, j) => {
          const i = batch * 10 + j + 1;
          return ctx.swarm.slack_post({
            channelId: String(payload.channelId),
            message: "chat budget item " + i,
          });
        }),
      )) as Answer[];
      for (const r of results) {
        if (r?.success === true) okCount++;
        else if (!earlyFailure) earlyFailure = { status: r?.status, message: r?.message ?? r?.data?.error };
      }
    }
    const call61 = (await ctx.swarm.slack_post({
      channelId: String(payload.channelId),
      message: "chat budget item 61",
    })) as Answer;
    const taskRes = (await ctx.swarm.task_send({
      task: "separate chat budget check ${mark}",
      allowDuplicate: true,
    })) as Answer;
    return block(
      JSON.stringify({
        okCount,
        earlyFailure,
        call61: {
          success: call61?.success,
          status: call61?.status,
          message: call61?.message ?? call61?.data?.message ?? call61?.data?.error,
        },
        taskSend: {
          success: taskRes?.success,
          status: taskRes?.status,
          message: taskRes?.message ?? taskRes?.data?.message ?? taskRes?.data?.error,
        },
      }),
    );
  });
};

export default extension;
`;
}

function legacyChatHooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-legacy/")) return;
    const channelId = args.key.slice(${mark.length + 8});
    const res = (await ctx.swarm.slack_post({
      channelId,
      message: "legacy extension post ${mark}",
    })) as { success?: boolean; status?: number; data?: Record<string, unknown> };
    // Closed to extensions, also to one that acts through its own agent or through a script.
    const calls = {
      link_list: { of: { kind: "ui-page", ref: "/usage" } },
      app_actionRun: { appId: "none", action: "none" },
      task_actionRun: { action: "swarm:task.cancel", input: { task: "none" } },
    };
    const refused: Record<string, string> = {};
    for (const [name, input] of Object.entries(calls)) {
      const answer = await (ctx.swarm as any)[name](input).catch(String);
      refused[name] = JSON.stringify(answer);
    }
    const script = JSON.stringify(await ctx.swarm.script_run({
      args: { calls },
      source: \`export default async ({ calls }: any, ctx: any) => {
        const refused: Record<string, string> = {};
        for (const [name, input] of Object.entries(calls)) {
          refused[name] = JSON.stringify(await ctx.swarm[name](input).catch(String));
        }
        return refused;
      }\`,
    }));
    return block(JSON.stringify({ success: res?.success, status: res?.status, messageTs: res?.data?.messageTs, refused, script }));
  });
};

export default extension;
`;
}

type Report = {
  success?: unknown;
  status?: unknown;
  message?: unknown;
  code?: unknown;
  threw?: unknown;
  /** What each closed tool answered to the extension. */
  refused?: Record<string, string>;
  /** What each closed tool answered to a script that the extension ran. */
  script?: unknown;
  channelId?: string;
  ts?: string;
  messageTs?: string;
  messageId?: string;
  threadId?: string;
  requestId?: string;
  url?: string;
  alreadyCancelled?: boolean;
  approvalStatus?: string;
  heard?: string | null;
};

export const extensionChatOps: Scenario = {
  name: "extension-chat-ops",
  order: 170.74,
  async run(outer) {
    const mark = `echat${outer.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const tag = outer.nonce
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 8);
    const forcedId = `forced-chat-${mark}`;
    const legacyId = `legacy-chat-${mark}`;
    const forcedToken = `aseext_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;

    // Local Telegram mock for Chat SDK `chat-post` verification.
    const telegramCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let tgMessageId = 5000;
    const tgBot = { id: 4343, is_bot: true, first_name: "Swarm", username: "swarm_ext_bot" };
    const tgGroupNumericId = -Number(`100${Number.parseInt(outer.nonce.slice(0, 7), 16)}`);
    const telegramMock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const body = asRecord(await request.json());
        telegramCalls.push({ method, body });
        if (method === "getMe") return Response.json({ ok: true, result: tgBot });
        if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
        if (method === "getChat") {
          const chatId = String(body.chat_id ?? "");
          if (chatId === String(tgGroupNumericId)) {
            return Response.json({
              ok: true,
              result: { id: tgGroupNumericId, type: "supergroup", title: "Ops" },
            });
          }
          if (chatId === "-10088888") {
            return Response.json({
              ok: true,
              result: { id: -10088888, type: "private", username: "fake_private" },
            });
          }
          return Response.json(
            { ok: false, error_code: 400, description: "Bad Request: chat not found" },
            { status: 400 },
          );
        }
        if (method === "sendMessage" || method === "sendRichMessage") {
          return Response.json({
            ok: true,
            result: {
              message_id: ++tgMessageId,
              date: Math.floor(Date.now() / 1000),
              chat: { id: body.chat_id, type: "supergroup" },
              from: tgBot,
              text: body.text ?? asRecord(body.rich_message).markdown,
            },
          });
        }
        if (["setMyCommands", "deleteWebhook"].includes(method)) {
          return Response.json({ ok: true, result: true });
        }
        return Response.json({ ok: false, description: `Unexpected ${method}` }, { status: 400 });
      },
    });

    // Local Discord REST mock for Chat SDK `chat-post` guild and DM verification.
    const discordCalls: Array<{ method: string; path: string; body: unknown }> = [];
    let discordMsgSeq = 9000;
    const discordChannels: Record<string, Record<string, unknown>> = {
      "999": { id: "999", type: 1 }, // ChannelType.DM
      "998": { id: "998", type: 3 }, // ChannelType.GroupDM
      "555": { id: "555", type: 0, guild_id: "111", name: "ops" }, // GuildText in guild 111
      "777": { id: "777", type: 11, guild_id: "111", parent_id: "555", name: "incident" }, // PublicThread
      "778": { id: "778", type: 1 }, // DM smuggled as thread segment
    };
    const discordMock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const text = await request.text();
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
        discordCalls.push({ method: request.method, path: url.pathname, body });
        const chanMatch = /^\/api\/v10\/channels\/(\d+)$/.exec(url.pathname);
        if (request.method === "GET" && chanMatch?.[1]) {
          const ch = discordChannels[chanMatch[1]];
          if (!ch)
            return Response.json({ message: "Unknown Channel", code: 10003 }, { status: 404 });
          return Response.json(ch);
        }
        const postMatch = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(url.pathname);
        if (request.method === "POST" && postMatch?.[1]) {
          return Response.json({
            id: String(++discordMsgSeq),
            channel_id: postMatch[1],
            content: asRecord(body).content ?? "",
          });
        }
        return Response.json(
          { message: `Unexpected ${request.method} ${url.pathname}` },
          { status: 404 },
        );
      },
    });

    // Local Slack Web API mock for Chat SDK Slack adapter (external channel + MPIM checks).
    const chatSlackCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let chatSlackSeq = 100;
    const chatSlackChannels: Record<string, Record<string, unknown>> = {
      C0INTCHAT: {
        id: "C0INTCHAT",
        name: "internal-ops",
        is_channel: true,
        is_group: false,
        is_im: false,
        is_mpim: false,
        is_ext_shared: false,
        is_pending_ext_shared: false,
      },
      C0EXTCHAT: {
        id: "C0EXTCHAT",
        name: "partner-shared",
        is_channel: true,
        is_group: false,
        is_im: false,
        is_mpim: false,
        is_ext_shared: true,
        is_pending_ext_shared: false,
      },
      G0MPIMCHAT: {
        id: "G0MPIMCHAT",
        name: "mpdm-a--b--c-1",
        is_channel: false,
        is_group: true,
        is_im: false,
        is_mpim: true,
        is_ext_shared: false,
        is_pending_ext_shared: false,
      },
    };
    const chatSlackMock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const method = new URL(request.url).pathname.split("/").at(-1) ?? "";
        const ct = request.headers.get("content-type") ?? "";
        const rawText = await request.text();
        let body: Record<string, unknown> = {};
        if (ct.includes("application/json")) {
          body = asRecord(rawText ? JSON.parse(rawText) : {});
        } else {
          body = Object.fromEntries(new URLSearchParams(rawText));
        }
        chatSlackCalls.push({ method, body });
        if (method === "auth.test") {
          return Response.json({
            ok: true,
            user_id: "U0CHATBOT",
            bot_id: "B0CHATBOT",
            user: "swarm",
          });
        }
        if (method === "conversations.info") {
          const ch = chatSlackChannels[String(body.channel ?? "")];
          if (!ch) return Response.json({ ok: false, error: "channel_not_found" });
          return Response.json({ ok: true, channel: ch });
        }
        if (method === "chat.postMessage") {
          return Response.json({
            ok: true,
            channel: body.channel,
            ts: `1700000100.${String(++chatSlackSeq).padStart(6, "0")}`,
          });
        }
        return Response.json({ ok: false, error: `unexpected_${method}` });
      },
    });

    const seeded = await legacyExtensionsFixture(`extension-chat-ops-seed-${mark}`, [
      {
        id: forcedId,
        name: `e2e-chat-forced-${mark}`,
        manifest: {
          name: `e2e-chat-forced-${mark}`,
          description: "Forced closed/denied chat grants check",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: {
          "hooks.ts":
            'import type { SwarmExtension } from "swarm-extension";\nconst e: SwarmExtension = () => {};\nexport default e;\n',
        },
        enabled: true,
      },
      {
        id: legacyId,
        name: `e2e-chat-legacy-${mark}`,
        manifest: {
          name: `e2e-chat-legacy-${mark}`,
          description: "Legacy-mode extension backward compatibility check",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": legacyChatHooks(mark) },
        enabled: true,
      },
    ]);
    const now = new Date().toISOString();
    const base = editDbFixture(seeded, `extension-chat-ops-${mark}`, (db) => {
      db.run(`UPDATE extensions SET identityMode = 'principal' WHERE id = ?`, [forcedId]);
      db.run(`UPDATE extension_versions SET identityMode = 'principal' WHERE extensionId = ?`, [
        forcedId,
      ]);
      const contentHash = db.get<{ contentHash: string }>(
        "SELECT contentHash FROM extension_versions WHERE extensionId = ? AND version = 1",
        [forcedId],
      )?.contentHash;
      if (!contentHash) throw new Error("forced chat fixture: version 1 missing");
      for (const op of ["slack-read", "slack-delete"]) {
        db.run(
          `INSERT INTO extension_permissions (extensionId, version, operation, contentHash, createdAt)
           VALUES (?, 1, ?, ?, ?)`,
          [forcedId, op, contentHash, now],
        );
      }
      db.run(
        `INSERT INTO extension_run_credentials (id, tokenHash, extensionId, version, contentHash, expiresAt, createdAt)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
        [
          `${forcedId}-credential`,
          createHash("sha256").update(forcedToken).digest("hex"),
          forcedId,
          contentHash,
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          now,
        ],
      );
    }).fixture;

    const slack = await startSlackMock(false);
    let sut: Awaited<ReturnType<ScenarioContext["startFixtureSut"]>> | undefined;
    let workerSession: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    let leadSession: Awaited<ReturnType<ScenarioContext["connectMcp"]>> | undefined;
    try {
      sut = await outer.startFixtureSut(base, {
        ...slack.mock.env,
        SLACK_DISABLE: "false",
        SLACK_BLOCK_EXTERNAL_CHANNELS: "true",
        EXTENSION_ALLOW_INLINE_INSTALL: "true",
        EXTENSION_HANDLER_TIMEOUT_MS: "30000",
        CHAT_SDK_ENABLED: "true",
        CHAT_SDK_ADAPTERS: JSON.stringify({
          telegram: {
            botToken: `telegram-bot-${mark}`,
            secretToken: `telegram-webhook-${mark}`,
            mode: "webhook",
          },
          discord: {
            botToken: `discord-bot-${mark}`,
            publicKey: "0".repeat(64),
            applicationId: "1234567890",
          },
        }),
        CHAT_SDK_API_URL_OVERRIDES: JSON.stringify({
          telegram: `http://127.0.0.1:${telegramMock.port}`,
          discord: `http://127.0.0.1:${discordMock.port}/api/v10`,
          slack: `http://127.0.0.1:${chatSlackMock.port}/api/`,
        }),
      });
      await slack.mock.waitForConnection(15_000);
      const ctx: ScenarioContext = {
        ...outer,
        api: sut.api,
        db: sut.db,
        connectMcp: sut.connectMcp,
        baseUrl: sut.baseUrl,
        slack: slack.mock,
      };

      const admin = await adminToken(ctx.api, `e2e-chat-admin-${mark}`);
      const workerId = await registerAgent(ctx, `echat-worker-${mark}`);
      const leadId = await ensureLead(ctx);
      workerSession = await ctx.connectMcp(workerId);
      leadSession = await ctx.connectMcp(leadId);

      const chatStatus = await ctx.api("GET", "/api/integrations/chat/status");
      expectStatus(chatStatus, [200], "chat status");
      const chatAdapters = asRecords(chatStatus.json, "adapters");
      expect(
        chatAdapters.find((a) => a.name === "telegram")?.health === "ok",
        "Telegram adapter failed to start against mock",
      );
      expect(
        chatAdapters.find((a) => a.name === "discord")?.health === "ok",
        "Discord adapter failed to start against mock",
      );

      // Add mocked Slack channel and DM target.
      const slackChannelId = ctx.slack.addChannel({
        id: `C0EC${tag}`,
        name: `ext-chat-${tag.toLowerCase()}`,
        withBot: true,
      }).id;
      const slackMpimId = ctx.slack.addChannel({
        id: `G0MP${tag}`,
        name: `mpdm-ext-${tag.toLowerCase()}`,
        is_private: true,
        withBot: true,
      }).id;
      const slackUserId = ctx.slack.user("alice").id;
      const slackDmId = `D0EC${tag}`;
      const tgGroupId = `telegram:${tgGroupNumericId}`;

      const invoke = async (
        prefix: string,
        op: string,
        payload: Record<string, unknown>,
      ): Promise<Report> => {
        const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
        const outcome = expectToolError(
          await callTool(workerSession!, "kv-get", {
            key: `${prefix}-${op}/${encoded}`,
          }),
          `${prefix} ${op}`,
        );
        return JSON.parse(outcome.message) as Report;
      };

      // Seed a Lead Slack message and a worker approval request (pending + resolved) for scope tests.
      const leadSlackPost = expectToolOk(
        await callTool(leadSession, "slack-post", {
          channelId: slackChannelId,
          message: `Lead Slack message ${mark}`,
        }),
        "lead slack-post",
      );
      const leadSlackTs = asString(leadSlackPost.data.messageTs, "lead slack ts");

      const workerPendingReq = expectToolOk(
        await callTool(workerSession, "request-human-input", {
          title: `Worker pending ${mark}`,
          questions: [{ id: "ok", type: "approval", label: "Approve worker?" }],
          detached: true,
        }),
        "worker pending approval",
      );
      const workerPendingReqId = asString(workerPendingReq.data.requestId, "worker pending req id");

      const workerApprovedReq = expectToolOk(
        await callTool(workerSession, "request-human-input", {
          title: `Worker resolved ${mark}`,
          questions: [{ id: "ok", type: "approval", label: "Approve worker 2?" }],
          detached: true,
        }),
        "worker resolved approval",
      );
      const workerApprovedReqId = asString(
        workerApprovedReq.data.requestId,
        "worker resolved req id",
      );
      expectStatus(
        await ctx.api("POST", `/api/approval-requests/${workerApprovedReqId}/respond`, {
          apiKey: admin.token,
          body: { responses: { ok: { approved: true } } },
        }),
        [200],
        "admin approves worker request",
      );

      // ----------------------------------------------------------- Install extensions A and B
      const extAName = `e2e-chat-a-${mark}`;
      const extBName = `e2e-chat-b-${mark}`;
      const markB = `${mark}b`;

      const installedB = await installInline(ctx.api, {
        manifest: {
          name: extBName,
          description: "Other chat extension",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": chatHooks(markB) },
      });
      const extBId = asString(asRecord(installedB.extension).id, "extB id");
      await grantActiveVersion(ctx.api, admin, extBId, ["slack-post", "request-human-input"]);
      expectStatus(await ctx.api("POST", `/api/extensions/${extBId}/enable`), [200], "enable extB");

      const extBPost = await invoke(markB, "slack-post", {
        channelId: slackChannelId,
        message: `ExtB Slack message ${mark}`,
      });
      expect(extBPost.success === true, `extB slack-post: ${JSON.stringify(extBPost)}`);
      const extBSlackTs = asString(extBPost.messageTs, "extB slack ts");

      const extBApproval = await invoke(markB, "request-human-input", {
        title: `ExtB request ${mark}`,
        questions: [{ id: "ok", type: "approval", label: "Approve B?" }],
      });
      expect(extBApproval.success === true, `extB approval: ${JSON.stringify(extBApproval)}`);
      const extBReqId = asString(extBApproval.requestId, "extB request id");

      const installedA = await installInline(ctx.api, {
        manifest: {
          name: extAName,
          description: "Chat and human input extension e2e",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": chatHooks(mark, "v1") },
      });
      const extAId = asString(asRecord(installedA.extension).id, "extA id");
      const opsScan = asRecord(installedA.runtimeOperations);
      expect(
        JSON.stringify(opsScan.used) === JSON.stringify([...CHAT_GRANTS].sort()),
        `install scan used: ${JSON.stringify(opsScan)}`,
      );
      expect(
        JSON.stringify(opsScan.unsupported) === JSON.stringify(["slack-read"]),
        `install scan unsupported: ${JSON.stringify(opsScan)}`,
      );

      // Grant API refuses closed and denied chat tools with 400.
      const grantsA = asRecord(
        (await ctx.api("GET", `/api/extensions/${extAId}/runtime-grants`)).json,
      );
      for (const badOp of ["slack-read", "chat-open-dm", "post-message", "slack-create-channel"]) {
        expectStatus(
          await ctx.api("PUT", `/api/extensions/${extAId}/runtime-grants`, {
            apiKey: admin.token,
            body: {
              version: grantsA.activeVersion,
              contentHash: grantsA.activeContentHash,
              operations: [badOp],
            },
          }),
          [400],
          `grant ${badOp} must be refused`,
        );
      }

      expectStatus(await ctx.api("POST", `/api/extensions/${extAId}/enable`), [200], "enable extA");

      // ----------------------------------------------------------- 1. No grant: every op refused (403)
      for (const [op, payload] of [
        ["slack-post", { channelId: slackChannelId, message: "blocked" }],
        ["slack-start-thread", { channelId: slackChannelId, message: "blocked" }],
        ["slack-update", { channelId: slackChannelId, messageTs: leadSlackTs, message: "blocked" }],
        ["chat-post", { adapter: "telegram", threadId: tgGroupId, text: "blocked" }],
        [
          "request-human-input",
          { title: "blocked", questions: [{ id: "q", type: "approval", label: "x" }] },
        ],
        ["cancel-approval-request", { requestId: workerPendingReqId }],
      ] as const) {
        const res = await invoke(mark, op, payload);
        expect(
          res.success === false &&
            res.status === 403 &&
            String(res.message).includes("/runtime-grants"),
          `no-grant ${op} was not 403 with grant hint: ${JSON.stringify(res)}`,
        );
      }

      // ----------------------------------------------------------- 2. Forced DB grant rows stay closed
      for (const [tool, args] of [
        ["slack-read", { channelId: slackChannelId }],
        ["slack-delete", { channelId: slackChannelId, messageTs: leadSlackTs }],
      ] as const) {
        const forcedRes = await ctx.api("POST", "/api/mcp-bridge", {
          apiKey: forcedToken,
          body: { tool, args },
        });
        expectStatus(forcedRes, [403], `forced ${tool} must stay 403`);
      }

      // ----------------------------------------------------------- 3. Grant all six operations
      await grantActiveVersion(ctx.api, admin, extAId, CHAT_GRANTS);

      // Slack: start thread + post reply + update own message.
      const threadRes = await invoke(mark, "slack-start-thread", {
        channelId: slackChannelId,
        message: `ExtA thread root ${mark}`,
      });
      expect(
        threadRes.success === true &&
          threadRes.channelId === slackChannelId &&
          typeof threadRes.ts === "string",
        `slack-start-thread failed: ${JSON.stringify(threadRes)}`,
      );
      const extAThreadTs = asString(threadRes.ts, "extA thread ts");
      const rootPostCall = ctx.slack
        .apiCalls("chat.postMessage")
        .find((c) => c.args.channel === slackChannelId && c.args.username === extAName);
      expect(
        rootPostCall !== undefined && rootPostCall.args.username === extAName,
        "slack-start-thread did not set username to extension name",
      );
      const rootActor = ctx.db.get<{ created_by: string | null }>(
        sql`SELECT created_by FROM slack_messages WHERE channel_id = ${slackChannelId} AND ts = ${extAThreadTs}`,
      );
      expect(
        rootActor?.created_by === `extension:${extAId}@1`,
        `slack-start-thread actor: ${JSON.stringify(rootActor)}`,
      );

      const replyRes = await invoke(mark, "slack-post", {
        channelId: slackChannelId,
        threadTs: extAThreadTs,
        message: `ExtA thread reply ${mark}`,
      });
      expect(
        replyRes.success === true && typeof replyRes.messageTs === "string",
        `slack-post reply failed: ${JSON.stringify(replyRes)}`,
      );

      const updateOwn = await invoke(mark, "slack-update", {
        channelId: slackChannelId,
        messageTs: extAThreadTs,
        message: `ExtA thread root updated ${mark}`,
      });
      expect(updateOwn.success === true, `slack-update own failed: ${JSON.stringify(updateOwn)}`);

      // Backward compatibility (v2.21.1): slack-post still accepts a Slack user ID (U...).
      const dmPostRes = await invoke(mark, "slack-post", {
        channelId: slackUserId,
        message: `ExtA DM compat ${mark}`,
      });
      expect(
        dmPostRes.success === true && typeof dmPostRes.messageTs === "string",
        `slack-post to user ID regressed: ${JSON.stringify(dmPostRes)}`,
      );
      const dmActor = ctx.db.get<{ created_by: string | null }>(
        sql`SELECT created_by FROM slack_messages WHERE ts = ${String(dmPostRes.messageTs)}`,
      );
      expect(
        dmActor?.created_by === `extension:${extAId}@1`,
        `slack-post DM actor: ${JSON.stringify(dmActor)}`,
      );

      // Slack new-tool scope refusals: slack-start-thread refuses U.../D..., group DMs (is_mpim),
      // and failed conversations.info lookups (fail closed).
      const slackPostCountBefore = ctx.slack.apiCalls("chat.postMessage").length;
      const slackOpenCountBefore = ctx.slack.apiCalls("conversations.open").length;
      for (const payload of [
        { channelId: slackUserId, message: "dm thread blocked" },
        { channelId: slackDmId, message: "dm channel thread blocked" },
      ] as const) {
        const res = await invoke(mark, "slack-start-thread", payload);
        expect(
          res.success === false && res.code === "forbidden",
          `slack-start-thread DM target was not forbidden: ${JSON.stringify(res)}`,
        );
      }
      expect(
        ctx.slack.apiCalls("chat.postMessage").length === slackPostCountBefore &&
          ctx.slack.apiCalls("conversations.open").length === slackOpenCountBefore,
        "refused slack-start-thread DM targets still called Slack API",
      );

      // Group DM (mpim) with a G... ID is refused via conversations.info (is_mpim: true).
      ctx.slack.injectFault({
        method: "conversations.info",
        error: "e2e_mpim_info",
        extra: {
          ok: true,
          channel: {
            id: slackMpimId,
            is_mpim: true,
            is_im: false,
            is_group: true,
            is_channel: false,
          },
        },
      });
      const mpimRes = await invoke(mark, "slack-start-thread", {
        channelId: slackMpimId,
        message: "group dm blocked",
      });
      expect(
        mpimRes.success === false && mpimRes.code === "forbidden",
        `slack-start-thread G... mpim was not forbidden: ${JSON.stringify(mpimRes)}`,
      );

      // Failed conversations.info lookup fails closed.
      ctx.slack.injectFault({
        method: "conversations.info",
        error: "channel_not_found",
      });
      const lookupFailRes = await invoke(mark, "slack-start-thread", {
        channelId: slackMpimId,
        message: "lookup failure blocked",
      });
      expect(
        lookupFailRes.success === false && lookupFailRes.code === "forbidden",
        `slack-start-thread failed lookup did not fail closed: ${JSON.stringify(lookupFailRes)}`,
      );
      expect(
        ctx.slack.apiCalls("chat.postMessage").length === slackPostCountBefore,
        "refused mpim/lookup-error slack-start-thread still called chat.postMessage",
      );

      // Reserved Swarm button action_ids (including task_feedback) refused on both slack-post and slack-start-thread.
      for (const [op, actionId] of [
        ["slack-start-thread", "hitl_answer:approve"],
        ["slack-start-thread", "task_feedback"],
        ["slack-post", "task_feedback"],
      ] as const) {
        const reservedRes = await invoke(mark, op, {
          channelId: slackChannelId,
          message: "reserved",
          blocks: [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  text: { type: "plain_text", text: "Click" },
                  action_id: actionId,
                },
              ],
            },
          ],
        });
        expect(
          reservedRes.success === false && String(reservedRes.message).includes(actionId),
          `${op} reserved action_id ${actionId} was not refused: ${JSON.stringify(reservedRes)}`,
        );
      }

      const updateCountBefore = ctx.slack.apiCalls("chat.update").length;
      for (const [label, ts] of [
        ["extB message", extBSlackTs],
        ["lead message", leadSlackTs],
        ["unknown ts", "1700000000.999999"],
      ] as const) {
        const res = await invoke(mark, "slack-update", {
          channelId: slackChannelId,
          messageTs: ts,
          message: "hijack",
        });
        expect(
          res.success === false && res.code === "forbidden",
          `slack-update (${label}) was not forbidden: ${JSON.stringify(res)}`,
        );
      }
      expect(
        ctx.slack.apiCalls("chat.update").length === updateCountBefore,
        "refused slack-update still called chat.update",
      );

      // ----------------------------------------------------------- 4. Chat SDK (chat-post)
      const tgBefore = telegramCalls.length;
      const chatPosted = await invoke(mark, "chat-post", {
        adapter: "telegram",
        threadId: tgGroupId,
        text: `ExtA Telegram alert ${mark}`,
      });
      expect(
        chatPosted.success === true && typeof chatPosted.messageId === "string",
        `chat-post Telegram group failed: ${JSON.stringify(chatPosted)}`,
      );
      const sentTg = telegramCalls
        .slice(tgBefore)
        .find((c) => c.method === "sendMessage" || c.method === "sendRichMessage");
      const sentTgText = String(sentTg?.body.text ?? asRecord(sentTg?.body.rich_message).markdown);
      expect(
        sentTgText.startsWith(`[Extension: ${extAName}]`) &&
          sentTgText.includes(`ExtA Telegram alert ${mark}`),
        `chat-post missing extension sender prefix: ${sentTgText}`,
      );

      // Self-skip on post.chat.message: extA hears Lead's chat-post, never its own.
      const leadChatPost = expectToolOk(
        await callTool(leadSession, "chat-post", {
          adapter: "telegram",
          threadId: tgGroupId,
          text: `Lead Telegram post ${mark}`,
        }),
        "lead chat-post",
      );
      const leadTgMsgId = asString(leadChatPost.data.messageId, "lead tg msg id");
      const sawLeadChat = await pollUntil(
        async () =>
          (await invoke(mark, "heard-chat", { messageId: leadTgMsgId })).heard === "outbound",
        5_000,
        200,
      );
      expect(sawLeadChat, "extA did not receive Lead's post.chat.message");
      expect(
        (await invoke(mark, "heard-chat", { messageId: chatPosted.messageId })).heard === null,
        "extA heard its own chat-post (missing self-skip)",
      );

      // chat-post scope refusals: Telegram/Slack/Discord/Teams DMs & group chats, Rocket.Chat, attachments.
      const tgSendCountBefore = telegramCalls.filter(
        (c) => c.method === "sendMessage" || c.method === "sendRichMessage",
      ).length;
      const discordPostsBefore = discordCalls.filter((c) => c.method === "POST").length;
      const b64u = (v: string) => Buffer.from(v, "utf8").toString("base64url");
      const teamsService = b64u("https://smba.trafficmanager.net/amer/");
      for (const [label, payload] of [
        ["Telegram DM", { adapter: "telegram", threadId: "telegram:991001", text: "dm" }],
        ["Telegram biz DM", { adapter: "telegram", threadId: "telegram:biz:c1:123", text: "dm" }],
        [
          "Telegram getChat private",
          { adapter: "telegram", threadId: "telegram:-10088888", text: "dm" },
        ],
        [
          "Telegram getChat lookup error",
          { adapter: "telegram", threadId: "telegram:-10099999", text: "fail closed" },
        ],
        ["Slack DM", { adapter: "slack", channelId: "slack:D12345", text: "dm" }],
        ["Discord @me DM", { adapter: "discord", threadId: "discord:@me:12345", text: "dm" }],
        [
          "Discord DM wrapped with numeric guild",
          { adapter: "discord", threadId: "discord:1:999", text: "dm bypass" },
        ],
        [
          "Discord GroupDM wrapped with numeric guild",
          { adapter: "discord", threadId: "discord:1:998", text: "group dm bypass" },
        ],
        [
          "Discord guild mismatch",
          { adapter: "discord", threadId: "discord:999:555", text: "wrong guild" },
        ],
        [
          "Discord lookup error (fail closed)",
          { adapter: "discord", threadId: "discord:111:404", text: "unknown channel" },
        ],
        [
          "Discord DM smuggled in 4th thread segment",
          { adapter: "discord", threadId: "discord:111:555:778", text: "thread bypass" },
        ],
        [
          "Teams @thread.v2 group chat",
          {
            adapter: "teams",
            threadId: `teams:${b64u("19:abc@thread.v2")}:${teamsService}`,
            text: "group chat",
          },
        ],
        [
          "Teams @thread.v2 with forged :channel suffix",
          {
            adapter: "teams",
            threadId: `teams:${b64u("19:abc@thread.v2")}:${teamsService}:channel`,
            text: "forged channel suffix",
          },
        ],
        [
          "Teams 1:1 DM",
          {
            adapter: "teams",
            threadId: `teams:${b64u("19:user_app@unq.gbl.spaces")}:${teamsService}`,
            text: "personal dm",
          },
        ],
        ["Rocket.Chat", { adapter: "rocketchat", channelId: "rocketchat:room123", text: "hi" }],
        [
          "file attachments",
          {
            adapter: "telegram",
            threadId: tgGroupId,
            text: "files",
            attachments: ["thoughts/a/report.txt"],
          },
        ],
      ] as const) {
        const res = await invoke(mark, "chat-post", payload);
        expect(
          res.success === false && res.code === "forbidden",
          `chat-post refusal (${label}): ${JSON.stringify(res)}`,
        );
      }
      expect(
        telegramCalls.filter((c) => c.method === "sendMessage" || c.method === "sendRichMessage")
          .length === tgSendCountBefore,
        "refused Telegram chat-post still sent a message",
      );
      expect(
        discordCalls.filter((c) => c.method === "POST").length === discordPostsBefore,
        "refused Discord chat-post still called POST /channels/.../messages",
      );

      // Valid Discord guild channel and guild thread succeed after live verification.
      const discordOk = await invoke(mark, "chat-post", {
        adapter: "discord",
        threadId: "discord:111:555",
        text: `ExtA Discord guild alert ${mark}`,
      });
      expect(
        discordOk.success === true && typeof discordOk.messageId === "string",
        `chat-post Discord guild channel failed: ${JSON.stringify(discordOk)}`,
      );
      const discordThreadOk = await invoke(mark, "chat-post", {
        adapter: "discord",
        threadId: "discord:111:555:777",
        text: `ExtA Discord thread alert ${mark}`,
      });
      expect(
        discordThreadOk.success === true && typeof discordThreadOk.messageId === "string",
        `chat-post Discord guild thread failed: ${JSON.stringify(discordThreadOk)}`,
      );

      // ----------------------------------------------------------- 5. Human input & approval cancel
      // Refuse config questions.
      const configQRefused = await invoke(mark, "request-human-input", {
        title: "Config attempt",
        questions: [
          {
            id: "cfg",
            type: "config",
            label: "Set secret",
            config: { key: "EXT_FORBIDDEN_KEY", scope: "global", isSecret: false },
          },
        ],
      });
      expect(
        configQRefused.success === false && configQRefused.code === "forbidden",
        `config question was not refused: ${JSON.stringify(configQRefused)}`,
      );

      // Create two own detached approval requests (one to cancel, one for human approval).
      const req1 = await invoke(mark, "request-human-input", {
        title: `Retry failed job ${mark}`,
        questions: [{ id: "retry", type: "approval", label: "Approve retry?" }],
      });
      expect(
        req1.success === true && typeof req1.requestId === "string" && typeof req1.url === "string",
        `request-human-input req1 failed: ${JSON.stringify(req1)}`,
      );
      const req1Id = asString(req1.requestId, "req1 id");
      const req1Row = ctx.db.get<{
        title: string;
        sourceTaskId: string | null;
        workflowRunId: string | null;
        createdByAgentId: string | null;
        created_by: string | null;
      }>(
        sql`SELECT title, "sourceTaskId", "workflowRunId", "createdByAgentId", created_by FROM approval_requests WHERE id = ${req1Id}`,
      );
      expect(
        req1Row?.title === `[Extension: ${extAName}] Retry failed job ${mark}` &&
          req1Row.sourceTaskId === null &&
          req1Row.workflowRunId === null &&
          req1Row.createdByAgentId === `extension:${extAId}@1` &&
          req1Row.created_by === null,
        `req1 DB row mismatch: ${JSON.stringify(req1Row)}`,
      );

      // An extension run credential can NEVER answer an approval request on behalf of a person.
      const forgedAnswer = await ctx.api("POST", `/api/approval-requests/${req1Id}/respond`, {
        apiKey: forcedToken,
        body: { responses: { retry: { approved: true } } },
      });
      expectStatus(
        forgedAnswer,
        [401, 403],
        "extension credential must not answer approval request",
      );

      // Refuse cancelling foreign (other extension, worker pending, worker approved) and unknown IDs.
      for (const [label, id] of [
        ["extB request", extBReqId],
        ["worker pending", workerPendingReqId],
        ["worker approved (no status leak)", workerApprovedReqId],
        ["unknown uuid", crypto.randomUUID()],
      ] as const) {
        const res = await invoke(mark, "cancel-approval-request", { requestId: id });
        expect(
          res.success === false && res.code === "forbidden",
          `cancel-approval-request (${label}) was not forbidden: ${JSON.stringify(res)}`,
        );
      }
      expect(
        ctx.db.get<{ status: string }>(
          sql`SELECT status FROM approval_requests WHERE id = ${extBReqId}`,
        )?.status === "pending",
        "extB request was mutated by extA cancel attempt",
      );

      // Cancel own pending request: succeeds and records extension:<id>@1 as resolvedBy.
      const cancelled1 = await invoke(mark, "cancel-approval-request", {
        requestId: req1Id,
        reason: "superseded",
      });
      expect(
        cancelled1.success === true && cancelled1.approvalStatus === "cancelled",
        `cancel own request failed: ${JSON.stringify(cancelled1)}`,
      );
      const req1After = ctx.db.get<{ status: string; resolvedBy: string | null }>(
        sql`SELECT status, "resolvedBy" FROM approval_requests WHERE id = ${req1Id}`,
      );
      expect(
        req1After?.status === "cancelled" && req1After.resolvedBy === `extension:${extAId}@1`,
        `cancelled req1 row: ${JSON.stringify(req1After)}`,
      );

      // Human answers req2 -> extA receives post.approval.resolved.
      const req2 = await invoke(mark, "request-human-input", {
        title: `Approve retry 2 ${mark}`,
        questions: [{ id: "retry", type: "approval", label: "Approve retry 2?" }],
      });
      expect(req2.success === true, `request-human-input req2 failed: ${JSON.stringify(req2)}`);
      const req2Id = asString(req2.requestId, "req2 id");
      expectStatus(
        await ctx.api("POST", `/api/approval-requests/${req2Id}/respond`, {
          apiKey: admin.token,
          body: { responses: { retry: { approved: true } } },
        }),
        [200],
        "admin approves extA req2",
      );
      const sawApproval = await pollUntil(
        async () =>
          (await invoke(mark, "heard-approval", { requestId: req2Id })).heard === "approved",
        5_000,
        200,
      );
      expect(sawApproval, "extA did not receive post.approval.resolved for req2");

      // Version upgrade: v2 keeps ownership of v1's Slack messages and approval requests.
      const req3 = await invoke(mark, "request-human-input", {
        title: `Pre-upgrade req ${mark}`,
        questions: [{ id: "ok", type: "approval", label: "Wait for v2" }],
      });
      const req3Id = asString(req3.requestId, "req3 id");
      const installedV2 = await installInline(ctx.api, {
        manifest: {
          name: extAName,
          description: "Chat extension v2",
          version: "2.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": chatHooks(mark, "v2") },
      });
      const v2Hash = asString(asRecord(installedV2.runtimeOperations).contentHash, "v2 hash");
      expectStatus(
        await ctx.api("PUT", `/api/extensions/${extAId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 2, contentHash: v2Hash, operations: CHAT_GRANTS },
        }),
        [200],
        "grant v2 chat ops",
      );
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extAId}/activate-version`, {
          body: { version: 2, force: true },
        }),
        [200],
        "activate v2",
      );
      expect(
        (
          await invoke(mark, "slack-update", {
            channelId: slackChannelId,
            messageTs: extAThreadTs,
            message: `Updated from v2 ${mark}`,
          })
        ).success === true,
        "v2 could not edit v1 Slack message",
      );
      const v2Cancel = await invoke(mark, "cancel-approval-request", {
        requestId: req3Id,
        reason: "cancelled by v2",
      });
      expect(
        v2Cancel.success === true && v2Cancel.approvalStatus === "cancelled",
        `v2 could not cancel v1 approval request: ${JSON.stringify(v2Cancel)}`,
      );
      expect(
        ctx.db.get<{ resolvedBy: string | null }>(
          sql`SELECT "resolvedBy" FROM approval_requests WHERE id = ${req3Id}`,
        )?.resolvedBy === `extension:${extAId}@2`,
        "v2 cancel did not record @2 as resolvedBy",
      );

      // ----------------------------------------------------------- 6. 60/min chat-posting limit (separate budget)
      const markRate = `${mark}r`;
      const installedRate = await installInline(ctx.api, {
        manifest: {
          name: `e2e-chat-rate-${mark}`,
          description: "Chat post rate-limit check",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": rateHooks(markRate) },
      });
      const extRateId = asString(asRecord(installedRate.extension).id, "extRate id");
      await grantActiveVersion(ctx.api, admin, extRateId, ["slack-post", "send-task"]);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extRateId}/enable`),
        [200],
        "enable extRate",
      );
      const rateEncoded = Buffer.from(
        JSON.stringify({ channelId: slackChannelId }),
        "utf8",
      ).toString("base64url");
      const burstOutcome = expectToolError(
        await callTool(workerSession, "kv-get", { key: `${markRate}-burst/${rateEncoded}` }),
        "extRate burst-chat",
      );
      const burst = JSON.parse(burstOutcome.message) as {
        okCount: number;
        earlyFailure: unknown;
        call61: { success?: boolean; status?: number; message?: string };
        taskSend: { success?: boolean; status?: number; message?: string };
      };
      expect(
        burst.okCount === 60 && burst.earlyFailure === null,
        `first 60 slack_post calls did not all succeed: ${JSON.stringify(burst)}`,
      );
      expect(
        burst.call61.success === false &&
          burst.call61.status === 429 &&
          String(burst.call61.message).includes(
            "slack-post, slack-start-thread, slack-update, chat-post, request-human-input",
          ),
        `61st slack_post was not refused with 429 chat-post message: ${JSON.stringify(burst)}`,
      );
      expect(
        burst.taskSend.success === true,
        `send-task in same window was refused (budgets must be separate): ${JSON.stringify(burst)}`,
      );

      // ----------------------------------------------------------- 7. Legacy-mode extension unchanged
      const legacyOutcome = expectToolError(
        await callTool(workerSession, "kv-get", { key: `${mark}-legacy/${slackChannelId}` }),
        "legacy extension slack_post",
      );
      const legacyReport = JSON.parse(legacyOutcome.message) as Report;
      expect(
        legacyReport.success === true && typeof legacyReport.messageTs === "string",
        `legacy-mode extension slack_post regressed: ${JSON.stringify(legacyReport)}`,
      );
      for (const [tool, reason] of [
        ["link_list", "Extensions cannot use links"],
        ["app_actionRun", "Extensions cannot run app actions"],
        ["task_actionRun", "Extensions cannot run task actions"],
      ] as const) {
        const direct = String(legacyReport.refused?.[tool]);
        expect(direct.includes(reason), `a legacy extension used ${tool}: ${direct}`);
        expect(
          String(legacyReport.script).includes(reason),
          `a script of a legacy extension used ${tool}: ${legacyReport.script}`,
        );
      }

      // ----------------------------------------------------------- 8. Chat SDK Slack: external channel & MPIM guards
      // Switch built-in Slack off and enable Chat SDK Slack adapter against chatSlackMock.
      await putConfig(ctx, { key: "SLACK_DISABLE", value: "true" });
      await putConfig(ctx, {
        key: "CHAT_SDK_ADAPTERS",
        value: JSON.stringify({
          slack: {
            botToken: `xoxb-chat-slack-${mark}`,
            signingSecret: `secret-chat-slack-${mark}`,
            mode: "webhook",
          },
        }),
        isSecret: true,
      });
      await reloadConfig(ctx);
      const slackChatReady = await pollUntil(async () => {
        const st = await ctx.api("GET", "/api/integrations/chat/status");
        return asRecords(st.json, "adapters").find((a) => a.name === "slack")?.health === "ok";
      }, 15_000);
      expect(slackChatReady, "Chat SDK Slack adapter did not become ready against mock");

      const chatSlackPostsBefore = chatSlackCalls.filter(
        (c) => c.method === "chat.postMessage",
      ).length;
      const extSlackRefused = await invoke(mark, "chat-post", {
        adapter: "slack",
        channelId: "slack:C0EXTCHAT",
        text: "external slack connect blocked",
      });
      expect(
        extSlackRefused.success === false &&
          extSlackRefused.code === "forbidden" &&
          String(extSlackRefused.message).includes("SLACK_BLOCK_EXTERNAL_CHANNELS"),
        `chat-post Slack Connect channel was not blocked: ${JSON.stringify(extSlackRefused)}`,
      );
      const mpimSlackRefused = await invoke(mark, "chat-post", {
        adapter: "slack",
        channelId: "slack:G0MPIMCHAT",
        text: "group dm blocked",
      });
      expect(
        mpimSlackRefused.success === false && mpimSlackRefused.code === "forbidden",
        `chat-post Slack MPIM was not forbidden: ${JSON.stringify(mpimSlackRefused)}`,
      );
      expect(
        chatSlackCalls.filter((c) => c.method === "chat.postMessage").length ===
          chatSlackPostsBefore,
        "refused Chat SDK Slack targets still called chat.postMessage",
      );

      const intSlackOk = await invoke(mark, "chat-post", {
        adapter: "slack",
        channelId: "slack:C0INTCHAT",
        text: `ExtA Chat SDK Slack internal ${mark}`,
      });
      expect(
        intSlackOk.success === true && typeof intSlackOk.messageId === "string",
        `chat-post Slack internal channel failed: ${JSON.stringify(intSlackOk)}`,
      );
    } finally {
      await leadSession?.close().catch(() => {});
      await workerSession?.close().catch(() => {});
      await sut?.stop();
      await stopSlackMock(slack, false);
      telegramMock.stop(true);
      discordMock.stop(true);
      chatSlackMock.stop(true);
    }
  },
};
